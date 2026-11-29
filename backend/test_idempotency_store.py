from __future__ import annotations

import asyncio
import os
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from google.api_core.exceptions import FailedPrecondition
from google.cloud.firestore_v1 import DELETE_FIELD
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_document import AsyncDocumentReference
from google.cloud.firestore_v1.async_transaction import AsyncTransaction

from backend.idempotency_store import (
    _BACKGROUND_CLEANUP_TASKS,
    FirestoreIdempotencyStore,
    IdempotencyClaim,
    IdempotencyDecision,
    release_claim_before_provider_start,
    retain_claim_after_ambiguous_budget_reservation,
)

SECRET = "test-only-idempotency-secret-32-bytes-minimum"


async def _new_pair(*, ttl_seconds: int = 60, clock=None):
    if not os.environ.get("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = os.environ.get("GOOGLE_CLOUD_PROJECT", "useit-test")
    collection = f"test_idempotency_{uuid.uuid4().hex[:16]}"
    first_client = AsyncClient(project=project)
    second_client = AsyncClient(project=project)
    options = {"ttl_seconds": ttl_seconds, "collection": collection}
    if clock is not None:
        options["clock"] = clock
    first = FirestoreIdempotencyStore(first_client, SECRET, **options)
    second = FirestoreIdempotencyStore(second_client, SECRET, **options)
    return collection, first_client, second_client, first, second


async def _close_pair(collection, first_client, second_client):
    try:
        await first_client.recursive_delete(first_client.collection(collection))
    finally:
        first_client.close()
        second_client.close()


@pytest.mark.asyncio
async def test_concurrent_claims_from_independent_clients_allow_exactly_one_winner(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b'{"scene":"synthetic","imageFingerprint":"not-an-image"}'
    reference = first_client.collection(collection).document(first.document_id_for_key(key))
    original_get = AsyncDocumentReference.get
    first_reads = 0
    barrier = asyncio.Barrier(2)

    async def synchronized_get(document, *args, **kwargs):
        nonlocal first_reads
        snapshot = await original_get(document, *args, **kwargs)
        if document.path == reference.path and first_reads < 2:
            first_reads += 1
            await asyncio.wait_for(barrier.wait(), timeout=5)
        return snapshot

    monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
    try:
        results = await asyncio.gather(first.claim(key, payload), second.claim(key, payload))
        assert sorted(result.decision.value for result in results) == ["claimed", "duplicate"]
        winner = next(result for result in results if result.decision is IdempotencyDecision.CLAIMED)
        assert winner.claim is not None
        assert await first.mark_completed(winner.claim) is True
        duplicate = await second.claim(key, payload)
        assert duplicate.decision is IdempotencyDecision.DUPLICATE
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_same_key_with_different_payload_is_rejected_without_overwrite():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    try:
        claimed = await first.claim(key, b"payload-one")
        assert claimed.claim is not None
        mismatch = await second.claim(key, b"payload-two")
        assert mismatch.decision is IdempotencyDecision.PAYLOAD_MISMATCH
        assert await first.mark_completed(claimed.claim) is True
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_provider_outcome_unknown_remains_blocked_after_ttl_and_migrates_legacy_expiry():
    initial_time = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    current_time = [initial_time]
    collection, first_client, second_client, first, second = await _new_pair(
        ttl_seconds=60,
        clock=lambda: current_time[0],
    )
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"provider-may-have-processed"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await first.mark_outcome_unknown(claimed.claim) is True
        reference = first_client.collection(collection).document(claimed.claim.document_id)
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == "outcome_unknown"
        assert "expires_at" not in stored

        # Simulate a legacy writer that gave an uncertain outcome a TTL.
        await reference.update({"expires_at": initial_time + timedelta(seconds=60)})
        current_time[0] += timedelta(seconds=61)

        retry = await second.claim(key, payload)
        assert retry.decision is IdempotencyDecision.DUPLICATE
        migrated = (await reference.get()).to_dict() or {}
        assert migrated["status"] == "outcome_unknown"
        assert "expires_at" not in migrated

        mismatch = await second.claim(key, b"different-provider-payload")
        assert mismatch.decision is IdempotencyDecision.PAYLOAD_MISMATCH
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_pre_provider_failure_persists_retryable_state_and_allows_safe_same_payload_retry(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"provider-not-started"
    original_update = AsyncDocumentReference.update
    lost_ack = False

    async def commit_then_lose_release_ack(document, data, *args, **kwargs):
        nonlocal lost_ack
        if data.get("status") == "retryable_pre_provider" and not lost_ack:
            await original_update(document, data, *args, **kwargs)
            lost_ack = True
            raise TimeoutError("simulated lost pre-provider release acknowledgement")
        return await original_update(document, data, *args, **kwargs)

    monkeypatch.setattr(AsyncDocumentReference, "update", commit_then_lose_release_ack)
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await release_claim_before_provider_start(first, claimed.claim) is True
        assert lost_ack is True

        released = (
            await first_client.collection(collection)
            .document(claimed.claim.document_id)
            .get()
        ).to_dict() or {}
        assert released["status"] == "retryable_pre_provider"
        assert "lease_token" not in released
        assert isinstance(released.get("expires_at"), datetime)
        assert released["pre_provider_release_fingerprint"]

        # A different payload cannot reuse the released key.
        mismatch = await second.claim(key, b"different-provider-payload")
        assert mismatch.decision is IdempotencyDecision.PAYLOAD_MISMATCH

        retried = await second.claim(key, payload)
        assert retried.decision is IdempotencyDecision.CLAIMED
        assert retried.claim is not None
        assert retried.claim.lease_token != claimed.claim.lease_token

        current = (
            await first_client.collection(collection)
            .document(claimed.claim.document_id)
            .get()
        ).to_dict() or {}
        assert current["status"] == "processing"
        assert current["lease_token"] == retried.claim.lease_token
        assert "pre_provider_release_fingerprint" not in current

        # A delayed cleanup from the old request cannot release the successor.
        assert await first.release_before_provider_start(claimed.claim) is False
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_retryable_claim_without_release_fingerprint_remains_blocked():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"synthetic-pre-provider-request"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await release_claim_before_provider_start(first, claimed.claim)

        reference = first_client.collection(collection).document(claimed.claim.document_id)
        await reference.update({"pre_provider_release_fingerprint": DELETE_FIELD})

        retried = await second.claim(key, payload)
        assert retried.decision is IdempotencyDecision.DUPLICATE
        persisted = (await reference.get()).to_dict() or {}
        assert persisted["status"] == "retryable_pre_provider"
        assert "expires_at" not in persisted
        assert "pre_provider_release_fingerprint" not in persisted
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_pre_provider_release_retries_transient_store_errors():
    attempts = 0

    async def release(_claim):
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            raise TimeoutError("temporary Firestore acknowledgement failure")
        return True

    store = SimpleNamespace(release_before_provider_start=release)
    claim = IdempotencyClaim("document", "lease")
    assert await release_claim_before_provider_start(store, claim) is True
    assert attempts == 3


@pytest.mark.parametrize(
    ("helper", "method_name"),
    [
        (release_claim_before_provider_start, "release_before_provider_start"),
        (retain_claim_after_ambiguous_budget_reservation, "mark_outcome_unknown"),
    ],
)
@pytest.mark.asyncio
async def test_detached_cleanup_task_is_retained_until_completion(helper, method_name):
    started = asyncio.Event()
    finish = asyncio.Event()

    async def cleanup(_claim):
        started.set()
        await finish.wait()
        return True

    store = SimpleNamespace(**{method_name: cleanup})
    claim = IdempotencyClaim("cleanup-document", "cleanup-lease")
    before = set(_BACKGROUND_CLEANUP_TASKS)

    assert await helper(store, claim, timeout_seconds=0.01) is False
    await asyncio.wait_for(started.wait(), timeout=1.0)
    detached = [task for task in _BACKGROUND_CLEANUP_TASKS if task not in before]
    assert len(detached) == 1

    finish.set()
    await asyncio.wait_for(asyncio.gather(*detached), timeout=1.0)
    await asyncio.sleep(0)
    assert all(task not in _BACKGROUND_CLEANUP_TASKS for task in detached)


@pytest.mark.asyncio
async def test_pre_provider_release_continues_after_request_cancellation():
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def release(_claim):
        started.set()
        await finish.wait()
        completed.set()
        return True

    store = SimpleNamespace(release_before_provider_start=release)
    claim = IdempotencyClaim("document", "lease")
    request_task = asyncio.create_task(
        release_claim_before_provider_start(store, claim, timeout_seconds=2.0)
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)


@pytest.mark.asyncio
async def test_ambiguous_budget_outcome_retention_continues_after_request_cancellation():
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def mark_unknown(_claim):
        started.set()
        await finish.wait()
        completed.set()
        return True

    store = SimpleNamespace(mark_outcome_unknown=mark_unknown)
    claim = IdempotencyClaim("document", "lease")
    request_task = asyncio.create_task(
        retain_claim_after_ambiguous_budget_reservation(store, claim, timeout_seconds=2.0)
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)


@pytest.mark.asyncio
async def test_expired_processing_claim_remains_blocked_and_is_migrated_off_ttl():
    initial_time = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    collection, first_client, second_client, first, _ = await _new_pair(
        ttl_seconds=60,
        clock=lambda: initial_time,
    )
    second = FirestoreIdempotencyStore(
        second_client,
        SECRET,
        ttl_seconds=60,
        collection=collection,
        clock=lambda: initial_time + timedelta(seconds=61),
    )
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"still-processing"
    try:
        first_claim = await first.claim(key, payload)
        assert first_claim.claim is not None
        reference = first_client.collection(collection).document(first_claim.claim.document_id)
        # Simulate a legacy processing document created before terminal-only TTL.
        await reference.update({"expires_at": initial_time + timedelta(seconds=60)})

        retry = await second.claim(key, payload)
        assert retry.decision is IdempotencyDecision.DUPLICATE
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == "processing"
        assert "expires_at" not in stored
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_completed_record_expires_from_completion_time_without_waiting_for_ttl_cleanup(monkeypatch):
    initial_time = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    current_time = [initial_time]
    collection, first_client, second_client, first, second = await _new_pair(
        ttl_seconds=60,
        clock=lambda: current_time[0],
    )
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"completed-record"
    original_get = AsyncDocumentReference.get
    advanced_during_transaction = False

    async def advance_clock_during_transaction(document, *args, **kwargs):
        nonlocal advanced_during_transaction
        snapshot = await original_get(document, *args, **kwargs)
        if kwargs.get("transaction") is not None and not advanced_during_transaction:
            advanced_during_transaction = True
            current_time[0] += timedelta(seconds=30)
        return snapshot

    monkeypatch.setattr(AsyncDocumentReference, "get", advance_clock_during_transaction)
    try:
        first_claim = await first.claim(key, payload)
        assert first_claim.claim is not None
        assert await first.mark_completed(first_claim.claim) is True
        assert advanced_during_transaction is True
        terminal = (await first_client.collection(collection).document(first_claim.claim.document_id).get()).to_dict() or {}
        assert terminal["status"] == "completed"
        assert terminal["expires_at"] == current_time[0] + timedelta(seconds=60)
        assert terminal["completion_fingerprint"]

        # A retry after the creation-based expiry must still be blocked until
        # the completion-based expiry is reached.
        current_time[0] = initial_time + timedelta(seconds=61)
        before_completion_expiry = await second.claim(key, payload)
        assert before_completion_expiry.decision is IdempotencyDecision.DUPLICATE

        current_time[0] = initial_time + timedelta(seconds=91)
        after_completion_expiry = await second.claim(key, payload)
        assert after_completion_expiry.decision is IdempotencyDecision.CLAIMED
        renewed = (
            await first_client.collection(collection)
            .document(first_claim.claim.document_id)
            .get()
        ).to_dict() or {}
        assert renewed["status"] == "processing"
        assert "expires_at" not in renewed
        assert "completion_fingerprint" not in renewed
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_firestore_document_contains_only_hmacs_and_lifecycle_metadata():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b'{"imageUri":"data:image/jpeg;base64,PRIVATE_IMAGE_SENTINEL"}'
    try:
        result = await first.claim(key, payload)
        assert result.claim is not None
        snapshot = await first_client.collection(collection).document(first.document_id_for_key(key)).get()
        stored = snapshot.to_dict() or {}
        serialized = repr(stored)
        assert key not in serialized
        assert "PRIVATE_IMAGE_SENTINEL" not in serialized
        assert "data:image/jpeg" not in serialized
        assert set(stored) == {
            "schema_version",
            "request_hash",
            "status",
            "lease_token",
            "created_at",
            "updated_at",
        }
        assert stored["status"] == "processing"
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_check_connection_verifies_transactional_write_and_removes_probe():
    collection, first_client, second_client, first, second = await _new_pair()
    try:
        assert await first.check_connection() is True
        probe = first_client.collection(collection).document(first._health_probe_document_id)
        assert (await probe.get()).exists is False

        # The capability is cached for this process; later readiness checks are
        # read-only and must not recreate the temporary document.
        assert await first.check_connection() is True
        assert (await probe.get()).exists is False
        assert first._write_capability_verified is True
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_check_connection_cleans_probe_when_update_capability_is_denied(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    original_update = AsyncTransaction.update

    def reject_probe_update(transaction, reference, *args, **kwargs):
        if reference.id == first._health_probe_document_id:
            raise PermissionError("simulated Firestore update permission failure")
        return original_update(transaction, reference, *args, **kwargs)

    monkeypatch.setattr(AsyncTransaction, "update", reject_probe_update)
    try:
        with pytest.raises(PermissionError, match="simulated Firestore update permission failure"):
            await first.check_connection()

        probe = first_client.collection(collection).document(first._health_probe_document_id)
        assert (await probe.get()).exists is False
        assert first._write_capability_verified is False
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_invalid_keys_and_ttl_are_rejected_before_firestore_access():
    collection, first_client, second_client, first, second = await _new_pair()
    try:
        with pytest.raises(ValueError, match="Idempotency-Key"):
            await first.claim("short", b"payload")
        with pytest.raises(ValueError, match="request fingerprint"):
            await first.claim(f"analysis-{uuid.uuid4().hex}", b"")
        with pytest.raises(ValueError, match="TTL"):
            FirestoreIdempotencyStore(first_client, SECRET, ttl_seconds=30, collection=collection)
    finally:
        await _close_pair(collection, first_client, second_client)

@pytest.mark.parametrize("corrupt_status", [["unexpected"], {"unexpected": "state"}])
@pytest.mark.asyncio
async def test_unhashable_claim_state_with_legacy_expiry_remains_blocked_and_clears_ttl(corrupt_status):
    now = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    collection, first_client, second_client, first, _ = await _new_pair(
        ttl_seconds=60,
        clock=lambda: now,
    )
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"unknown-claim-state"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        reference = first_client.collection(collection).document(claimed.claim.document_id)
        await reference.update({
            "status": corrupt_status,
            "expires_at": now + timedelta(seconds=60),
        })

        retry = await first.claim(key, payload)
        assert retry.decision is IdempotencyDecision.DUPLICATE
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == corrupt_status
        assert "expires_at" not in stored
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_claim_confirms_ownership_when_firestore_create_acknowledgement_is_lost():
    state = {}

    class Snapshot:
        def __init__(self, exists, data=None):
            self.exists = exists
            self._data = data or {}

        def to_dict(self):
            return self._data

    class Document:
        async def get(self):
            return Snapshot(bool(state), dict(state))

        async def create(self, data, retry=None, timeout=None):
            state.update(data)
            raise TimeoutError("simulated lost Firestore write acknowledgement")

    document = Document()
    client = SimpleNamespace(collection=lambda _name: SimpleNamespace(document=lambda _id: document))
    store = FirestoreIdempotencyStore(client, SECRET)

    result = await store.claim("analysis-ambiguous-write-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.CLAIMED
    assert result.claim is not None
    assert state["status"] == "processing"
    assert state["lease_token"] == result.claim.lease_token


@pytest.mark.asyncio
async def test_claim_confirms_ownership_when_expired_record_update_acknowledgement_is_lost():
    now = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    state = {
        "status": "completed",
        "request_hash": "old-request-hash",
        "expires_at": now - timedelta(seconds=1),
    }
    initial_version = object()
    committed_version = object()

    class Snapshot:
        def __init__(self, data, version):
            self.exists = True
            self._data = dict(data)
            self.update_time = version

        def to_dict(self):
            return self._data

    class Document:
        async def get(self):
            version = committed_version if "lease_token" in state else initial_version
            return Snapshot(state, version)

        async def update(self, data, option=None, retry=None, timeout=None):
            state.update(data)
            state.pop("expires_at", None)
            raise TimeoutError("simulated lost Firestore update acknowledgement")

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-ambiguous-update-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.CLAIMED
    assert result.claim is not None
    assert state["status"] == "processing"
    assert state["lease_token"] == result.claim.lease_token
    assert "expires_at" not in state



@pytest.mark.asyncio
async def test_completed_claim_can_be_confirmed_after_lost_write_acknowledgement(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    try:
        claimed = await first.claim(key, b"completed-response-in-memory")
        assert claimed.claim is not None
        original_mark_completed = first.mark_completed

        async def mark_completed_then_lose_ack(claim):
            assert await original_mark_completed(claim) is True
            raise TimeoutError("simulated lost completion acknowledgement")

        monkeypatch.setattr(first, "mark_completed", mark_completed_then_lose_ack)
        with pytest.raises(TimeoutError, match="lost completion acknowledgement"):
            await first.mark_completed(claimed.claim)

        assert await first.confirm_completed(claimed.claim) is True
        wrong_lease = IdempotencyClaim(claimed.claim.document_id, "different-lease-token")
        assert await first.confirm_completed(wrong_lease) is False
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.parametrize("interruption", ["cancelled", "confirmation_read", "late_commit"])
@pytest.mark.asyncio
async def test_interrupted_claim_acquisition_releases_only_the_confirmed_pre_provider_lease(interruption):
    state = {}
    version = 0
    create_started = asyncio.Event()
    allow_create_ack = asyncio.Event()
    released = asyncio.Event()
    confirmation_read_failed = False
    original_lease_token = None

    class Snapshot:
        def __init__(self):
            self.exists = bool(state)
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            nonlocal confirmation_read_failed
            if (
                state
                and interruption == "confirmation_read"
                and not confirmation_read_failed
            ):
                confirmation_read_failed = True
                raise TimeoutError("simulated confirmation read failure")
            return Snapshot()

        async def create(self, data, retry=None, timeout=None):
            nonlocal original_lease_token
            original_lease_token = data["lease_token"]
            create_started.set()
            if interruption == "late_commit":
                async def commit_later():
                    nonlocal version
                    await asyncio.sleep(0.05)
                    state.update(data)
                    version += 1

                asyncio.create_task(commit_later())
                raise TimeoutError("simulated delayed Firestore create commit")
            state.update(data)
            if interruption == "cancelled":
                await allow_create_ack.wait()
                return
            raise TimeoutError("simulated lost create acknowledgement")

        async def update(self, data, option=None, retry=None, timeout=None):
            nonlocal version
            for key, value in data.items():
                if value is DELETE_FIELD:
                    state.pop(key, None)
                else:
                    state[key] = value
            version += 1
            if state.get("status") == "retryable_pre_provider":
                released.set()

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET)
    key = "analysis-interrupted-acquisition-1234"
    payload = b"synthetic-pre-provider-request"
    request_task = asyncio.create_task(store.claim(key, payload))

    await asyncio.wait_for(create_started.wait(), timeout=1.0)
    if interruption == "cancelled":
        request_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await request_task
        allow_create_ack.set()
    else:
        expected_error = (
            "simulated delayed Firestore create commit"
            if interruption == "late_commit"
            else "simulated lost create acknowledgement"
        )
        with pytest.raises(TimeoutError, match=expected_error):
            await request_task

    await asyncio.wait_for(released.wait(), timeout=8.0)
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert isinstance(state.get("expires_at"), datetime)
    assert state["pre_provider_release_fingerprint"]
    assert original_lease_token is not None

    retried = await store.claim(key, payload)
    assert retried.decision is IdempotencyDecision.CLAIMED
    assert retried.claim is not None
    assert retried.claim.lease_token != original_lease_token
    assert state["status"] == "processing"
    assert state["lease_token"] == retried.claim.lease_token

@pytest.mark.asyncio
async def test_expired_completed_replacement_preserves_concurrent_owner_lease():
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    key = "analysis-expired-owner-conflict-1234"
    payload = b"synthetic-expired-completed-request"
    version = 0
    state = {
        "status": "completed",
        "expires_at": now - timedelta(seconds=1),
    }

    class Snapshot:
        def __init__(self):
            self.exists = True
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            nonlocal version
            state.clear()
            state.update(
                {
                    "status": "processing",
                    "lease_token": "another-owner-lease",
                    "request_hash": "f" * 64,
                }
            )
            version += 1
            raise FailedPrecondition("simulated concurrent version update")

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)
    state["request_hash"] = store._digest(b"useit:request-fingerprint:v1", payload)

    result = await store.claim(key, payload)

    assert result.decision is IdempotencyDecision.PAYLOAD_MISMATCH
    assert state["status"] == "processing"
    assert state["lease_token"] == "another-owner-lease"
    assert state["request_hash"] == "f" * 64


@pytest.mark.parametrize("predecessor_status", ["retryable_pre_provider", "completed"])
@pytest.mark.asyncio
async def test_ambiguous_replacement_recovers_after_stale_predecessor_read(monkeypatch, predecessor_status):
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    key = "analysis-replacement-late-update-1234"
    payload = b"synthetic-replacement-request"
    state = {
        "status": predecessor_status,
        "expires_at": (
            now + timedelta(seconds=60)
            if predecessor_status == "retryable_pre_provider"
            else now - timedelta(seconds=1)
        ),
    }
    if predecessor_status == "retryable_pre_provider":
        state["pre_provider_release_fingerprint"] = "a" * 64
    else:
        state["completion_fingerprint"] = "b" * 64

    version = 0
    update_started = asyncio.Event()
    stale_snapshot_captured = asyncio.Event()
    update_committed = asyncio.Event()
    stale_predecessor_returned = asyncio.Event()
    released = asyncio.Event()
    predecessor_reads = 0
    fresh_reads = 0
    late_commit_task = None

    class Snapshot:
        def __init__(self):
            self.exists = True
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            nonlocal predecessor_reads, fresh_reads
            if update_started.is_set() and not stale_predecessor_returned.is_set():
                predecessor_reads += 1
                stale_snapshot = Snapshot()
                stale_snapshot_captured.set()
                await update_committed.wait()
                stale_predecessor_returned.set()
                return stale_snapshot
            if update_committed.is_set():
                fresh_reads += 1
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            nonlocal version, late_commit_task
            update_started.set()

            async def commit_after_predecessor_snapshot():
                nonlocal version
                await stale_snapshot_captured.wait()
                for field, value in data.items():
                    if value is DELETE_FIELD:
                        state.pop(field, None)
                    else:
                        state[field] = value
                version += 1
                update_committed.set()

            late_commit_task = asyncio.create_task(commit_after_predecessor_snapshot())
            raise TimeoutError("simulated ambiguous Firestore replacement acknowledgement")

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)
    state["request_hash"] = store._digest(b"useit:request-fingerprint:v1", payload)

    async def release_before_provider_start(claim):
        assert update_committed.is_set()
        if (
            state.get("status") != "processing"
            or state.get("lease_token") != claim.lease_token
            or state.get("request_hash") != store._digest(b"useit:request-fingerprint:v1", payload)
        ):
            return False
        state["status"] = "retryable_pre_provider"
        state.pop("lease_token", None)
        state["expires_at"] = now + timedelta(seconds=store._ttl_seconds)
        state["pre_provider_release_fingerprint"] = store._digest(
            b"useit:idempotency-pre-provider-release:v1",
            claim.lease_token.encode("utf-8"),
        )
        state["updated_at"] = now
        released.set()
        return True

    monkeypatch.setattr(store, "release_before_provider_start", release_before_provider_start)
    with pytest.raises(TimeoutError, match="simulated ambiguous Firestore replacement acknowledgement"):
        await store.claim(key, payload)

    assert late_commit_task is not None
    await asyncio.wait_for(late_commit_task, timeout=1.0)
    await asyncio.wait_for(released.wait(), timeout=3.0)
    assert predecessor_reads == 1
    assert stale_predecessor_returned.is_set()
    assert fresh_reads >= 1
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert isinstance(state.get("expires_at"), datetime)
    assert state["pre_provider_release_fingerprint"]

@pytest.mark.asyncio
async def test_malformed_retryable_record_expiry_is_removed_with_snapshot_precondition():
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": "f" * 64,
        "pre_provider_release_fingerprint": "malformed",
        "expires_at": now + timedelta(seconds=60),
    }
    version = 7
    writes = []

    class Snapshot:
        exists = True

        def __init__(self):
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert option == {"last_update_time": version}
            assert retry is None
            assert timeout == 5.0
            writes.append(dict(data))
            for key, value in data.items():
                if value is DELETE_FIELD:
                    state.pop(key, None)
                else:
                    state[key] = value

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **kwargs: kwargs,
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-retryable-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert writes == [{"expires_at": DELETE_FIELD}]
    assert "expires_at" not in state


@pytest.mark.asyncio
async def test_malformed_retryable_expiry_cleanup_does_not_modify_replacement_owner():
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": "f" * 64,
        "pre_provider_release_fingerprint": "malformed",
        "expires_at": now + timedelta(seconds=60),
    }
    version = 7
    writes = []

    class Snapshot:
        exists = True

        def __init__(self):
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert option == {"last_update_time": version}
            writes.append(dict(data))
            state.clear()
            state.update(
                {
                    "status": "processing",
                    "lease_token": "replacement-owner-lease",
                    "request_hash": "e" * 64,
                    "expires_at": now + timedelta(seconds=90),
                }
            )
            raise FailedPrecondition("simulated concurrent replacement")

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **kwargs: kwargs,
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-replacement-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert len(writes) == 1
    assert state["status"] == "processing"
    assert state["lease_token"] == "replacement-owner-lease"
    assert state["expires_at"] == now + timedelta(seconds=90)


@pytest.mark.asyncio
async def test_interrupted_replacement_polls_past_stale_predecessor_snapshot(monkeypatch):
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    claim = IdempotencyClaim("interrupted-replacement-document", "replacement-lease")
    request_hash = "a" * 64
    state = {
        "status": "completed",
        "request_hash": "b" * 64,
        "expires_at": now - timedelta(seconds=1),
    }
    version = 7
    reads = 0
    released = asyncio.Event()

    class Snapshot:
        exists = True

        def __init__(self):
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            nonlocal reads
            reads += 1
            snapshot = Snapshot()
            if reads == 1:
                async def commit_after_stale_read():
                    nonlocal version
                    await asyncio.sleep(0)
                    state.clear()
                    state.update(
                        {
                            "status": "processing",
                            "lease_token": claim.lease_token,
                            "request_hash": request_hash,
                        }
                    )
                    version += 1

                asyncio.create_task(commit_after_stale_read())
            return snapshot

    document = Document()
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)

    async def release_exact_claim(store_arg, claim_arg, *, attempts, timeout_seconds):
        assert store_arg is store
        assert claim_arg == claim
        assert attempts == 3
        assert timeout_seconds == 3.0
        assert state["status"] == "processing"
        assert state["lease_token"] == claim.lease_token
        assert state["request_hash"] == request_hash
        state["status"] = "retryable_pre_provider"
        state.pop("lease_token", None)
        state["expires_at"] = now + timedelta(seconds=store._ttl_seconds)
        state["pre_provider_release_fingerprint"] = store._digest(
            b"useit:idempotency-pre-provider-release:v1",
            claim.lease_token.encode("utf-8"),
        )
        released.set()
        return True

    monkeypatch.setattr("backend.idempotency_store.release_claim_before_provider_start", release_exact_claim)

    recovered = await store._recover_interrupted_claim_acquisition(
        document,
        claim,
        request_hash,
        predecessor_update_time=7,
    )

    assert recovered is True
    assert reads >= 2
    assert released.is_set()
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert state["pre_provider_release_fingerprint"]


@pytest.mark.parametrize(
    ("request_hash", "release_fingerprint"),
    [
        (float("nan"), "malformed"),
        ("f" * 64, float("nan")),
        (float("nan"), float("nan")),
    ],
    ids=["request-hash-nan", "release-fingerprint-nan", "both-identity-fields-nan"],
)
@pytest.mark.asyncio
async def test_malformed_retryable_nan_identity_fields_keep_expiry_removed(request_hash, release_fingerprint):
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": request_hash,
        "pre_provider_release_fingerprint": release_fingerprint,
        "expires_at": now + timedelta(seconds=60),
    }
    version = 7
    writes = []

    class Snapshot:
        exists = True

        def __init__(self):
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert option == {"last_update_time": version}
            assert retry is None
            assert timeout == 5.0
            writes.append(dict(data))
            for key, value in data.items():
                if value is DELETE_FIELD:
                    state.pop(key, None)
                else:
                    state[key] = value

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **kwargs: kwargs,
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-nan-identity-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert writes == [{"expires_at": DELETE_FIELD}]
    assert "expires_at" not in state


@pytest.mark.asyncio
async def test_malformed_retryable_nan_identity_cleanup_confirms_ambiguous_write():
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": float("nan"),
        "pre_provider_release_fingerprint": float("nan"),
        "expires_at": now + timedelta(seconds=60),
    }
    version = 9

    class Snapshot:
        exists = True

        def __init__(self):
            self.update_time = version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert option == {"last_update_time": version}
            assert retry is None
            assert timeout == 5.0
            state.pop("expires_at", None)
            raise TimeoutError("simulated ambiguous Firestore acknowledgement")

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **kwargs: kwargs,
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-nan-ambiguous-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert "expires_at" not in state
