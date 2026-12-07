from __future__ import annotations

import asyncio
import hashlib
import os
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from backend import idempotency_store
from google.cloud.firestore_v1 import DELETE_FIELD
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_document import AsyncDocumentReference
from google.cloud.firestore_v1.async_transaction import AsyncTransaction

from backend.idempotency_store import (
    FirestoreIdempotencyStore,
    IdempotencyClaim,
    IdempotencyDecision,
    release_claim_before_provider_start,
    retain_claim_after_ambiguous_budget_reservation,
    settle_completed_claim,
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
    legacy_barrier = f"{collection[:40]}{idempotency_store.DEFAULT_REPLAY_BARRIER_COLLECTION_SUFFIX}"
    if collection == idempotency_store.DEFAULT_IDEMPOTENCY_COLLECTION:
        barrier_collections = (legacy_barrier,)
    else:
        fingerprint = hashlib.sha256(collection.encode("utf-8")).hexdigest()[:16]
        current_barrier = (
            f"{collection}_{fingerprint}{idempotency_store.DEFAULT_REPLAY_BARRIER_COLLECTION_SUFFIX}"
        )
        barrier_collections = tuple(dict.fromkeys((current_barrier, legacy_barrier)))
    cleanup_error = None
    try:
        for name in (collection, *barrier_collections):
            try:
                await first_client.recursive_delete(first_client.collection(name))
            except Exception as exc:
                cleanup_error = cleanup_error or exc
        if cleanup_error is not None:
            raise cleanup_error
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
async def test_durable_replay_barrier_blocks_claim_after_primary_record_is_missing():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"provider-outcome-cannot-be-replayed"
    primary = first_client.collection(collection).document(first.document_id_for_key(key))
    barrier = first_client.collection(first._replay_barrier_collection).document(first.document_id_for_key(key))
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await first.mark_outcome_unknown(claimed.claim) is True
        assert (await barrier.get()).exists

        # Simulate historical TTL deletion of the primary claim. The independent
        # replay barrier must still prevent a new provider dispatch.
        await primary.delete()
        duplicate = await second.claim(key, payload)
        mismatch = await second.claim(key, b"different-provider-outcome")

        assert duplicate.decision is IdempotencyDecision.DUPLICATE
        assert mismatch.decision is IdempotencyDecision.PAYLOAD_MISMATCH
        assert not (await primary.get()).exists
    finally:
        await _close_pair(collection, first_client, second_client)



@pytest.mark.asyncio
async def test_restored_expired_completed_primary_cannot_bypass_replay_barrier():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"restored-completed-primary-with-uncertain-outcome"
    document_id = first.document_id_for_key(key)
    primary = first_client.collection(collection).document(document_id)
    barrier = first_client.collection(first._replay_barrier_collection).document(document_id)
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await first.mark_outcome_unknown(claimed.claim) is True
        assert (await barrier.get()).exists

        # Simulate restore ordering: a TTL-expired completed primary is restored
        # while the independent non-TTL uncertain-outcome barrier remains present.
        await primary.update(
            {
                "status": "completed",
                "expires_at": datetime.now(timezone.utc) - timedelta(seconds=1),
            }
        )

        duplicate = await second.claim(key, payload)
        mismatch = await second.claim(key, b"different-restored-provider-payload")

        assert duplicate.decision is IdempotencyDecision.DUPLICATE
        assert mismatch.decision is IdempotencyDecision.PAYLOAD_MISMATCH
        restored = (await primary.get()).to_dict() or {}
        assert restored["status"] == "completed"
        assert restored["expires_at"] < datetime.now(timezone.utc)
        assert (await barrier.get()).exists
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_replay_barrier_read_failure_fails_closed_before_primary_claim(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"barrier-read-must-succeed"
    primary = first_client.collection(collection).document(first.document_id_for_key(key))
    original_get = AsyncDocumentReference.get

    async def fail_barrier_read(document, *args, **kwargs):
        if document.path.startswith(f"{first._replay_barrier_collection}/"):
            raise TimeoutError("simulated replay barrier read failure")
        return await original_get(document, *args, **kwargs)

    monkeypatch.setattr(AsyncDocumentReference, "get", fail_barrier_read)
    try:
        with pytest.raises(TimeoutError, match="replay barrier"):
            await first.claim(key, payload)
        assert not (await original_get(primary)).exists
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_replay_barrier_namespaces_do_not_collide_for_shared_collection_prefix():
    if not os.environ.get("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = os.environ.get("GOOGLE_CLOUD_PROJECT", "useit-test")
    client = AsyncClient(project=project)
    shared_prefix = f"test_{uuid.uuid4().hex}_{uuid.uuid4().hex[:2]}"
    collection_a = f"{shared_prefix}a"
    collection_b = f"{shared_prefix}b"
    first = FirestoreIdempotencyStore(client, SECRET, collection=collection_a)
    second = FirestoreIdempotencyStore(client, SECRET, collection=collection_b)
    key = f"analysis-{uuid.uuid4().hex}"
    cleanup_names = {
        collection_a,
        collection_b,
        first._replay_barrier_collection,
        second._replay_barrier_collection,
        first._legacy_replay_barrier_collection,
    }
    try:
        assert len(shared_prefix) == 40
        assert first._replay_barrier_collection != second._replay_barrier_collection
        first_claim = await first.claim(key, b"collection-a-payload")
        assert first_claim.claim is not None
        assert await first.mark_outcome_unknown(first_claim.claim) is True

        second_claim = await second.claim(key, b"collection-b-payload")
        assert second_claim.decision is IdempotencyDecision.CLAIMED
        assert second_claim.claim is not None
        assert await second.mark_outcome_unknown(second_claim.claim) is True
    finally:
        try:
            for name in cleanup_names:
                await client.recursive_delete(client.collection(name))
        finally:
            client.close()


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


@pytest.mark.asyncio
async def test_pre_provider_release_continues_after_request_cancellation():
    initial_cleanup_tasks = set(idempotency_store._BACKGROUND_CLEANUP_TASKS)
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
    tracked_cleanup = idempotency_store._BACKGROUND_CLEANUP_TASKS - initial_cleanup_tasks
    assert tracked_cleanup

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    await asyncio.sleep(0)
    assert all(task not in idempotency_store._BACKGROUND_CLEANUP_TASKS for task in tracked_cleanup)


@pytest.mark.asyncio
async def test_ambiguous_budget_outcome_retention_continues_after_request_cancellation():
    initial_cleanup_tasks = set(idempotency_store._BACKGROUND_CLEANUP_TASKS)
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
    tracked_cleanup = idempotency_store._BACKGROUND_CLEANUP_TASKS - initial_cleanup_tasks
    assert tracked_cleanup

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    await asyncio.sleep(0)
    assert all(task not in idempotency_store._BACKGROUND_CLEANUP_TASKS for task in tracked_cleanup)


@pytest.mark.asyncio
async def test_ambiguous_provider_outcome_retention_continues_after_request_cancellation():
    initial_cleanup_tasks = set(idempotency_store._BACKGROUND_CLEANUP_TASKS)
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
        idempotency_store.retain_claim_after_ambiguous_provider_execution(
            store,
            claim,
            timeout_seconds=2.0,
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task
    tracked_cleanup = idempotency_store._BACKGROUND_CLEANUP_TASKS - initial_cleanup_tasks
    assert tracked_cleanup

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    await asyncio.sleep(0)
    assert all(task not in idempotency_store._BACKGROUND_CLEANUP_TASKS for task in tracked_cleanup)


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
            for key, value in data.items():
                if value is DELETE_FIELD:
                    state.pop(key, None)
                else:
                    state[key] = value
            raise TimeoutError("simulated lost Firestore update acknowledgement")

    document = Document()

    class MissingDocument:
        async def get(self):
            return SimpleNamespace(exists=False, update_time=None, to_dict=lambda: None)

    missing_document = MissingDocument()
    client = SimpleNamespace(
        collection=lambda name: SimpleNamespace(
            document=lambda _id: (
                document if name == idempotency_store.DEFAULT_IDEMPOTENCY_COLLECTION else missing_document
            )
        ),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)
    # Legacy completed records remain eligible when their request digest is valid,
    # even if they predate completion_fingerprint.
    state["request_hash"] = store._digest(
        b"useit:request-fingerprint:v1",
        b"synthetic-request",
    )

    result = await store.claim("analysis-ambiguous-update-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.CLAIMED
    assert result.claim is not None
    assert state["status"] == "processing"
    assert state["lease_token"] == result.claim.lease_token
    assert "expires_at" not in state
    assert "completion_fingerprint" not in state


@pytest.mark.asyncio
async def test_expired_completed_claim_with_malformed_request_digest_stays_blocked_and_removes_ttl():
    now = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    state = {
        "status": "completed",
        "request_hash": "é",
        "expires_at": now - timedelta(seconds=1),
    }
    version = object()
    updates = []

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            updates.append(data)
            state.pop("expires_at", None)

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-completed-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert state["status"] == "completed"
    assert state["request_hash"] == "é"
    assert "expires_at" not in state
    assert updates == [{"expires_at": DELETE_FIELD}]


@pytest.mark.parametrize("completion_fingerprint", ["é", "not-a-valid-hmac-digest", None])
@pytest.mark.asyncio
async def test_expired_completed_claim_with_malformed_completion_fingerprint_stays_blocked_and_removes_ttl(completion_fingerprint):
    now = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    state = {
        "status": "completed",
        "request_hash": "a" * 64,
        "completion_fingerprint": completion_fingerprint,
        "expires_at": now - timedelta(seconds=1),
    }
    version = object()
    updates = []

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            updates.append(data)
            state.pop("expires_at", None)

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-completion-1234", b"synthetic-request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert state["status"] == "completed"
    assert state["request_hash"] == "a" * 64
    assert state["completion_fingerprint"] == completion_fingerprint
    assert "expires_at" not in state
    assert updates == [{"expires_at": DELETE_FIELD}]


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

    class AbsentBarrierDocument:
        async def get(self):
            return SimpleNamespace(exists=False, update_time=None, to_dict=lambda: {})

    barrier_document = AbsentBarrierDocument()

    def collection(name):
        selected_document = (
            document
            if name == idempotency_store.DEFAULT_IDEMPOTENCY_COLLECTION
            else barrier_document
        )
        return SimpleNamespace(document=lambda _id: selected_document)

    client = SimpleNamespace(
        collection=collection,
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

@pytest.mark.parametrize(
    ("barrier_payload", "expected_decision"),
    [
        (b"restored-retryable-payload", IdempotencyDecision.DUPLICATE),
        (b"different-retryable-payload", IdempotencyDecision.PAYLOAD_MISMATCH),
    ],
)
@pytest.mark.asyncio
async def test_restored_retryable_claim_cannot_bypass_replay_barrier(barrier_payload, expected_decision):
    now = datetime(2026, 12, 2, 0, 0, tzinfo=timezone.utc)
    key = "analysis-restored-retryable-barrier-1234"
    payload = b"restored-retryable-payload"
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    primary_state = {
        "status": "retryable_pre_provider",
        "request_hash": store._digest(b"useit:request-fingerprint:v1", payload),
        "pre_provider_release_fingerprint": "a" * 64,
        "expires_at": now + timedelta(seconds=60),
    }
    barrier_state = {
        "request_hash": store._digest(b"useit:request-fingerprint:v1", barrier_payload),
        "created_at": now,
    }

    class Snapshot:
        def __init__(self, data):
            self.exists = data is not None
            self.update_time = object()
            self._data = dict(data or {})

        def to_dict(self):
            return dict(self._data)

    class Document:
        def __init__(self, data):
            self.data = data
            self.updates = 0

        async def get(self):
            return Snapshot(self.data)

        async def update(self, *_args, **_kwargs):
            self.updates += 1
            raise AssertionError("A replay barrier must prevent retryable-claim replacement.")

    primary_document = Document(primary_state)
    barrier_document = Document(barrier_state)

    def collection(name):
        target = barrier_document if name == store._replay_barrier_collection else primary_document
        return SimpleNamespace(document=lambda _document_id: target)

    store._client.collection = collection
    result = await store.claim(key, payload)

    assert result.decision is expected_decision
    assert primary_document.updates == 0
    assert primary_document.data == primary_state
    assert barrier_document.data == barrier_state


@pytest.mark.parametrize("predecessor_status", ["retryable_pre_provider", "completed"])
@pytest.mark.asyncio
async def test_interrupted_replacement_recovers_after_a_stale_predecessor_read(monkeypatch, predecessor_status):
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    key = "analysis-retryable-late-update-1234"
    payload = b"synthetic-retryable-replacement"
    if predecessor_status == "retryable_pre_provider":
        state = {
            "status": predecessor_status,
            "expires_at": now + timedelta(seconds=60),
            "pre_provider_release_fingerprint": "a" * 64,
        }
    else:
        state = {
            "status": predecessor_status,
            "expires_at": now - timedelta(seconds=1),
        }
    version = 0
    update_started = asyncio.Event()
    snapshot_captured = asyncio.Event()
    allow_update_commit = asyncio.Event()
    update_committed = asyncio.Event()
    allow_stale_snapshot_return = asyncio.Event()
    released = asyncio.Event()
    stale_predecessor_returned = asyncio.Event()
    predecessor_reads = 0
    fresh_reads = 0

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
            if update_started.is_set() and not update_committed.is_set():
                predecessor_reads += 1
                # Capture the predecessor before the delayed write commits, then
                # return that stale snapshot only after the write task has finished.
                stale_snapshot = Snapshot()
                snapshot_captured.set()
                await allow_stale_snapshot_return.wait()
                stale_predecessor_returned.set()
                return stale_snapshot
            if update_committed.is_set():
                fresh_reads += 1
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            nonlocal version
            update_started.set()
            # The test controls commit and stale-read release independently; no
            # wall-clock sleep is needed to reproduce the acknowledgement race.
            await allow_update_commit.wait()
            for field, value in data.items():
                if value is DELETE_FIELD:
                    state.pop(field, None)
                else:
                    state[field] = value
            version += 1
            update_committed.set()

    document = Document()

    class MissingDocument:
        async def get(self):
            return SimpleNamespace(exists=False, update_time=None, to_dict=lambda: None)

    missing_document = MissingDocument()
    client = SimpleNamespace(
        collection=lambda name: SimpleNamespace(
            document=lambda _id: (
                document if name == idempotency_store.DEFAULT_IDEMPOTENCY_COLLECTION else missing_document
            )
        ),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)
    if predecessor_status == "completed":
        state["completion_fingerprint"] = store._digest(
            b"useit:idempotency-completed-lease:v1",
            b"previous-completed-lease",
        )
    state["request_hash"] = store._digest(
        b"useit:request-fingerprint:v1",
        payload,
    )

    async def release_before_provider_start(claim):
        assert update_committed.is_set()
        if (
            state.get("status") != "processing"
            or state.get("lease_token") != claim.lease_token
            or state.get("request_hash") != store._digest(
                b"useit:request-fingerprint:v1",
                payload,
            )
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
    request_task = asyncio.create_task(store.claim(key, payload))
    await asyncio.wait_for(update_started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    await asyncio.wait_for(snapshot_captured.wait(), timeout=5.0)
    allow_update_commit.set()
    await asyncio.wait_for(update_committed.wait(), timeout=1.0)
    allow_stale_snapshot_return.set()
    await asyncio.wait_for(released.wait(), timeout=5.0)
    assert predecessor_reads >= 1
    assert stale_predecessor_returned.is_set()
    assert update_committed.is_set()
    assert fresh_reads >= 1
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert isinstance(state.get("expires_at"), datetime)
    assert state["pre_provider_release_fingerprint"]



@pytest.mark.asyncio
async def test_interrupted_replacement_recovery_never_releases_a_successor_lease():
    now = datetime(2026, 11, 29, 0, 0, tzinfo=timezone.utc)
    payload = b"synthetic-successor-owner"
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    request_hash = store._digest(b"useit:request-fingerprint:v1", payload)
    state = {
        "status": "processing",
        "lease_token": "successor_owner_lease",
        "request_hash": request_hash,
    }

    class Snapshot:
        exists = True
        update_time = 2

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

    release = AsyncMock(return_value=True)
    store.release_before_provider_start = release
    stale_claim = IdempotencyClaim("document", "previous-owner-lease")

    recovered = await store._recover_interrupted_claim_acquisition(Document(), stale_claim, request_hash)

    assert recovered is False
    assert state == {
        "status": "processing",
        "lease_token": "successor_owner_lease",
        "request_hash": request_hash,
    }
    release.assert_not_awaited()



@pytest.mark.asyncio
async def test_retryable_claim_without_release_evidence_stays_blocked_and_removes_ttl():
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    payload = b"malformed-retryable-claim"
    digest_store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": digest_store._digest(b"useit:request-fingerprint:v1", payload),
        "expires_at": now + timedelta(seconds=60),
    }
    version = object()

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert data == {"expires_at": DELETE_FIELD}
            state.pop("expires_at", None)

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-release-1234", payload)

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert "expires_at" not in state


@pytest.mark.asyncio
async def test_non_ascii_stored_request_digest_fails_closed_and_removes_processing_ttl():
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    state = {
        "status": "processing",
        "request_hash": "é",
        "expires_at": now + timedelta(seconds=60),
    }
    version = object()

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert data == {"expires_at": DELETE_FIELD}
            state.pop("expires_at", None)

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET, clock=lambda: now)

    result = await store.claim("analysis-malformed-digest-1234", b"request")

    assert result.decision is IdempotencyDecision.DUPLICATE
    assert state["status"] == "processing"
    assert "expires_at" not in state


@pytest.mark.asyncio
async def test_release_refuses_non_ascii_stored_lease_token():
    state = {
        "status": "processing",
        "lease_token": "é",
        "request_hash": "a" * 64,
    }

    class Snapshot:
        exists = True
        update_time = object()

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store = FirestoreIdempotencyStore(client, SECRET)

    released = await store.release_before_provider_start(
        IdempotencyClaim("document", "valid_lease_token")
    )

    assert released is False
    assert state["status"] == "processing"
    assert state["lease_token"] == "é"


@pytest.mark.asyncio
async def test_confirm_completed_rejects_non_ascii_stored_fingerprint():
    state = {"status": "completed", "completion_fingerprint": "é"}

    class Snapshot:
        exists = True

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document)
    )
    store = FirestoreIdempotencyStore(client, SECRET)

    assert await store.confirm_completed(IdempotencyClaim("document", "valid_lease_token")) is False


@pytest.mark.asyncio
async def test_release_does_not_remove_successor_retryable_ttl_for_different_valid_lease():
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    original_claim = IdempotencyClaim("document", "original_lease_token")
    successor_token = "successor_lease_token"
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    state = {
        "status": "retryable_pre_provider",
        "request_hash": store._digest(b"useit:request-fingerprint:v1", b"successor-payload"),
        "pre_provider_release_fingerprint": store._digest(
            b"useit:idempotency-pre-provider-release:v1",
            successor_token.encode("utf-8"),
        ),
        "expires_at": now + timedelta(seconds=60),
    }
    version = object()

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            raise AssertionError("A stale lease must not mutate a valid successor record.")

    document = Document()
    store._client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )

    released = await store.release_before_provider_start(original_claim)

    assert released is False
    assert state["status"] == "retryable_pre_provider"
    assert state["pre_provider_release_fingerprint"] == store._digest(
        b"useit:idempotency-pre-provider-release:v1",
        successor_token.encode("utf-8"),
    )
    assert isinstance(state["expires_at"], datetime)


@pytest.mark.parametrize("request_hash", [None, "not-a-valid-hmac-digest"])
@pytest.mark.asyncio
async def test_release_refuses_processing_claim_with_malformed_request_digest_without_ttl(request_hash):
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    claim = IdempotencyClaim("document", "valid_lease_token")
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    state = {
        "status": "processing",
        "lease_token": claim.lease_token,
        "expires_at": now + timedelta(seconds=60),
    }
    if request_hash is not None:
        state["request_hash"] = request_hash
    version = object()
    updates = []

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            updates.append(data)
            assert data == {"expires_at": DELETE_FIELD}
            state.pop("expires_at", None)

    document = Document()
    store._client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )

    released = await store.release_before_provider_start(claim)

    assert released is False
    assert state["status"] == "processing"
    assert state["lease_token"] == claim.lease_token
    assert "expires_at" not in state
    assert "pre_provider_release_fingerprint" not in state
    assert updates == [{"expires_at": DELETE_FIELD}]


@pytest.mark.asyncio
async def test_release_refuses_retryable_record_without_request_digest_or_restoring_ttl():
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    claim = IdempotencyClaim("document", "valid_lease_token")
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    state = {
        "status": "retryable_pre_provider",
        "pre_provider_release_fingerprint": store._digest(
            b"useit:idempotency-pre-provider-release:v1",
            claim.lease_token.encode("utf-8"),
        ),
        "expires_at": now + timedelta(seconds=60),
    }
    version = object()

    class Snapshot:
        exists = True
        update_time = version

        def to_dict(self):
            return dict(state)

    class Document:
        async def get(self):
            return Snapshot()

        async def update(self, data, option=None, retry=None, timeout=None):
            assert data == {"expires_at": DELETE_FIELD}
            state.pop("expires_at", None)

    document = Document()
    client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document),
        write_option=lambda **_kwargs: object(),
    )
    store._client = client

    released = await store.release_before_provider_start(claim)

    assert released is False
    assert state["status"] == "retryable_pre_provider"
    assert "expires_at" not in state


@pytest.mark.asyncio
async def test_interrupted_replacement_recovery_polls_exact_predecessor_after_write_timeout():
    now = datetime(2026, 11, 29, 18, 0, tzinfo=timezone.utc)
    payload = b"late-firestore-replacement"
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET, clock=lambda: now)
    request_hash = store._digest(b"useit:request-fingerprint:v1", payload)
    claim = IdempotencyClaim("document", "valid_lease_token")
    predecessor_version = object()
    current_version = predecessor_version
    state = {
        "status": "completed",
        "request_hash": "b" * 64,
        "expires_at": now - timedelta(seconds=1),
    }
    reads = 0
    released = asyncio.Event()
    predecessor_read = asyncio.Event()

    class Snapshot:
        def __init__(self):
            self.exists = True
            self.update_time = current_version
            self._data = dict(state)

        def to_dict(self):
            return dict(self._data)

    class Document:
        async def get(self):
            nonlocal reads
            reads += 1
            snapshot = Snapshot()
            if reads == 1:
                # Capture the predecessor before allowing the simulated server commit.
                predecessor_read.set()
            return snapshot

    async def commit_late():
        nonlocal current_version
        await predecessor_read.wait()
        state.update({
            "status": "processing",
            "lease_token": claim.lease_token,
            "request_hash": request_hash,
        })
        state.pop("expires_at", None)
        current_version = object()

    async def timed_out_write():
        asyncio.create_task(commit_late())
        raise TimeoutError("simulated Firestore deadline with a late server-side commit")

    pending_write = asyncio.create_task(timed_out_write())

    async def release_exact_lease(release_claim):
        assert release_claim == claim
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

    store.release_before_provider_start = release_exact_lease
    recovered = await store._recover_interrupted_claim_acquisition(
        Document(),
        claim,
        request_hash,
        pending_write=pending_write,
        predecessor_update_time=predecessor_version,
    )

    assert recovered is True
    assert reads >= 2
    assert released.is_set()
    assert state["status"] == "retryable_pre_provider"
    assert "lease_token" not in state
    assert idempotency_store._has_retryable_release_evidence(state)


@pytest.mark.asyncio
async def test_confirm_completed_retries_transient_read_and_requires_matching_lease():
    claim = IdempotencyClaim("document", "valid_lease_token")
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET)
    fingerprint = store._digest(
        b"useit:idempotency-completed-lease:v1",
        claim.lease_token.encode("utf-8"),
    )
    state = {"status": "completed", "completion_fingerprint": fingerprint}

    class Snapshot:
        exists = True

        def to_dict(self):
            return dict(state)

    class Document:
        reads = 0

        async def get(self):
            self.reads += 1
            if self.reads == 1:
                raise RuntimeError("transient Firestore read failure")
            return Snapshot()

    document = Document()
    store._client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document)
    )

    assert await store.confirm_completed(claim) is True
    assert document.reads == 2



@pytest.mark.asyncio
async def test_confirm_completed_uses_final_read_reserve_after_initial_poll_failures(monkeypatch):
    claim = IdempotencyClaim("document", "valid_lease_token")
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET)
    fingerprint = store._digest(
        b"useit:idempotency-completed-lease:v1",
        claim.lease_token.encode("utf-8"),
    )
    completed = {"status": "completed", "completion_fingerprint": fingerprint}

    class Snapshot:
        exists = True

        def to_dict(self):
            return dict(completed)

    class Document:
        reads = 0

        async def get(self):
            self.reads += 1
            if self.reads == 1:
                raise RuntimeError("transient initial Firestore read failure")
            return Snapshot()

    document = Document()
    store._client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document)
    )
    store._finish = AsyncMock(return_value=False)
    monkeypatch.setattr(idempotency_store, "COMPLETION_CONFIRM_TIMEOUT_SECONDS", 0.5)
    monkeypatch.setattr(idempotency_store, "COMPLETION_POLL_TIMEOUT_SECONDS", 0.01)
    monkeypatch.setattr(idempotency_store, "COMPLETION_FINAL_READ_RESERVE_SECONDS", 0.2)

    assert await store.confirm_completed(claim) is True
    assert document.reads == 2
    store._finish.assert_not_awaited()


@pytest.mark.asyncio
async def test_confirm_completed_retries_final_read_after_settlement_write(monkeypatch):
    claim = IdempotencyClaim("document", "valid_lease_token")
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET)
    fingerprint = store._digest(
        b"useit:idempotency-completed-lease:v1",
        claim.lease_token.encode("utf-8"),
    )
    processing = {"status": "processing", "lease_token": claim.lease_token}
    completed = {"status": "completed", "completion_fingerprint": fingerprint}

    class Snapshot:
        exists = True

        def __init__(self, data):
            self.data = dict(data)

        def to_dict(self):
            return dict(self.data)

    class Document:
        reads = 0
        final_read_started = False
        final_read_attempts = 0

        async def get(self):
            self.reads += 1
            if not self.final_read_started:
                return Snapshot(processing)
            self.final_read_attempts += 1
            if self.final_read_attempts == 1:
                raise RuntimeError("transient final Firestore read failure")
            return Snapshot(completed)

    document = Document()
    store._client = SimpleNamespace(
        collection=lambda _name: SimpleNamespace(document=lambda _id: document)
    )

    async def finish(actual_claim, status, *, deadline=None):
        assert actual_claim == claim
        assert status == "outcome_unknown"
        assert deadline is not None
        document.final_read_started = True
        return False

    store._finish = AsyncMock(side_effect=finish)
    monkeypatch.setattr(idempotency_store, "COMPLETION_CONFIRM_TIMEOUT_SECONDS", 1.5)
    monkeypatch.setattr(idempotency_store, "COMPLETION_POLL_TIMEOUT_SECONDS", 0.5)
    monkeypatch.setattr(idempotency_store, "COMPLETION_FINAL_READ_RESERVE_SECONDS", 0.2)

    assert await store.confirm_completed(claim) is True
    assert document.final_read_attempts == 2
    store._finish.assert_awaited_once()


@pytest.mark.asyncio
async def test_confirm_completed_waits_for_late_completion_commit(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    claimed = await first.claim(key, b"late-completion")
    assert claimed.claim is not None
    reference = first_client.collection(collection).document(claimed.claim.document_id)
    original_get = AsyncDocumentReference.get
    processing_read = asyncio.Event()

    async def observe_processing_read(document, *args, **kwargs):
        snapshot = await original_get(document, *args, **kwargs)
        if document.path == reference.path and kwargs.get("transaction") is None:
            if snapshot.exists and (snapshot.to_dict() or {}).get("status") == "processing":
                processing_read.set()
        return snapshot

    async def commit_after_confirmation_starts():
        await asyncio.wait_for(processing_read.wait(), timeout=2)
        await asyncio.sleep(0.05)
        assert await first.mark_completed(claimed.claim) is True

    monkeypatch.setattr(AsyncDocumentReference, "get", observe_processing_read)
    completion = asyncio.create_task(commit_after_confirmation_starts())
    try:
        assert await asyncio.wait_for(first.confirm_completed(claimed.claim), timeout=3) is True
        await completion
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == "completed"
    finally:
        if not completion.done():
            completion.cancel()
        await asyncio.gather(completion, return_exceptions=True)
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_pre_provider_release_confirms_same_lease_after_version_conflict(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    claimed = await first.claim(key, b"confirmed-denial")
    assert claimed.claim is not None
    original_update = AsyncDocumentReference.update
    conflict_after_commit = False

    async def commit_then_report_conflict(document, data, *args, **kwargs):
        nonlocal conflict_after_commit
        if data.get("status") == "retryable_pre_provider" and not conflict_after_commit:
            await original_update(document, data, *args, **kwargs)
            conflict_after_commit = True
            raise idempotency_store.FailedPrecondition("simulated stale update-time acknowledgement")
        return await original_update(document, data, *args, **kwargs)

    monkeypatch.setattr(AsyncDocumentReference, "update", commit_then_report_conflict)
    try:
        assert await first.release_before_provider_start(claimed.claim) is True
        assert conflict_after_commit is True
        stored = (
            await first_client.collection(collection)
            .document(claimed.claim.document_id)
            .get()
        ).to_dict() or {}
        assert stored["status"] == "retryable_pre_provider"
        assert "lease_token" not in stored
        assert isinstance(stored.get("expires_at"), datetime)
        assert stored["pre_provider_release_fingerprint"]
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_pre_provider_release_retries_same_lease_after_concurrent_legacy_expiry_removal(monkeypatch):
    from google.cloud.firestore_v1 import DELETE_FIELD

    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    claimed = await first.claim(key, b"concurrent-legacy-expiry-removal")
    assert claimed.claim is not None
    reference = first_client.collection(collection).document(claimed.claim.document_id)
    await reference.update({
        "expires_at": first._now() + timedelta(seconds=first._ttl_seconds)
    })

    original_update = AsyncDocumentReference.update
    concurrent_change = False
    retry_writes = 0

    async def remove_expiry_then_conflict(document, data, *args, **kwargs):
        nonlocal concurrent_change, retry_writes
        if data.get("status") == "retryable_pre_provider" and not concurrent_change:
            # Simulate a concurrent legacy-claim reader removing only the
            # expiry field while preserving the same processing lease.
            await original_update(document, {"expires_at": DELETE_FIELD}, retry=None)
            concurrent_change = True
            raise idempotency_store.FailedPrecondition(
                "simulated concurrent legacy expiry removal"
            )
        if data.get("status") == "retryable_pre_provider":
            retry_writes += 1
        return await original_update(document, data, *args, **kwargs)

    monkeypatch.setattr(AsyncDocumentReference, "update", remove_expiry_then_conflict)
    try:
        assert await first.release_before_provider_start(claimed.claim) is True
        assert concurrent_change is True
        assert retry_writes == 1
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == "retryable_pre_provider"
        assert "lease_token" not in stored
        assert isinstance(stored.get("expires_at"), datetime)
        assert idempotency_store._has_retryable_release_evidence(stored)
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_completed_claim_settlement_continues_after_request_cancellation():
    initial_cleanup_tasks = set(idempotency_store._BACKGROUND_CLEANUP_TASKS)
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def mark_completed(_claim):
        started.set()
        await finish.wait()
        completed.set()
        return True

    store = SimpleNamespace(
        mark_completed=mark_completed,
        confirm_completed=AsyncMock(return_value=False),
    )
    claim = IdempotencyClaim("document", "lease")
    request_task = asyncio.create_task(
        settle_completed_claim(store, claim, timeout_seconds=2.0)
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    tracked_cleanup = idempotency_store._BACKGROUND_CLEANUP_TASKS - initial_cleanup_tasks
    assert tracked_cleanup
    assert not completed.is_set()

    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    await asyncio.sleep(0)
    assert all(task not in idempotency_store._BACKGROUND_CLEANUP_TASKS for task in tracked_cleanup)
    store.confirm_completed.assert_not_awaited()



@pytest.mark.asyncio
async def test_interrupted_claim_recovery_accepts_visible_exact_lease_while_write_ack_is_pending(monkeypatch):
    store = FirestoreIdempotencyStore(SimpleNamespace(), SECRET)
    claim = IdempotencyClaim("document", "visible_lease_token")
    request_hash = store._digest(b"useit:request-fingerprint:v1", b"visible-payload")

    class Snapshot:
        exists = True
        update_time = None

        def to_dict(self):
            return {
                "status": "processing",
                "lease_token": claim.lease_token,
                "request_hash": request_hash,
            }

    reference = SimpleNamespace(get=AsyncMock(return_value=Snapshot()))
    store.release_before_provider_start = AsyncMock(return_value=True)
    pending_write = asyncio.create_task(asyncio.Event().wait())
    original_wait_for = asyncio.wait_for
    wait_calls = 0

    async def time_out_initial_write_wait(awaitable, timeout):
        nonlocal wait_calls
        wait_calls += 1
        if wait_calls == 1:
            raise asyncio.TimeoutError
        return await original_wait_for(awaitable, timeout=timeout)

    monkeypatch.setattr(idempotency_store.asyncio, "wait_for", time_out_initial_write_wait)
    try:
        recovered = await store._recover_interrupted_claim_acquisition(
            reference,
            claim,
            request_hash,
            pending_write=pending_write,
        )
        assert recovered is True
        store.release_before_provider_start.assert_awaited_once_with(claim)
        assert not pending_write.done()
    finally:
        pending_write.cancel()
        await asyncio.gather(pending_write, return_exceptions=True)


@pytest.mark.asyncio
async def test_completed_claim_with_invalid_request_digest_is_retained_without_ttl():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"completed-with-corrupt-request-digest"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        reference = first_client.collection(collection).document(claimed.claim.document_id)
        await reference.update(
            {
                "request_hash": "invalid-request-digest",
                "expires_at": datetime.now(timezone.utc) - timedelta(seconds=1),
            }
        )

        assert await first.mark_completed(claimed.claim) is True
        stored = (await reference.get()).to_dict() or {}
        assert stored["status"] == "completed"
        assert stored["completion_fingerprint"]
        assert "expires_at" not in stored

        retry = await second.claim(key, payload)
        assert retry.decision is IdempotencyDecision.DUPLICATE
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_shielded_settlement_deadline_does_not_cancel_transaction_task():
    initial_cleanup_tasks = set(idempotency_store._BACKGROUND_CLEANUP_TASKS)
    started = asyncio.Event()
    release = asyncio.Event()

    async def delayed_settlement():
        started.set()
        await release.wait()
        return True

    settlement_task = asyncio.create_task(delayed_settlement())
    await asyncio.wait_for(started.wait(), timeout=1.0)

    with pytest.raises(asyncio.TimeoutError):
        await idempotency_store._await_shielded_task(
            settlement_task,
            timeout_seconds=0.01,
            operation="completion settlement",
        )

    assert not settlement_task.cancelled()
    assert settlement_task in idempotency_store._BACKGROUND_CLEANUP_TASKS

    release.set()
    assert await asyncio.wait_for(settlement_task, timeout=1.0) is True
    await asyncio.sleep(0)
    assert settlement_task not in idempotency_store._BACKGROUND_CLEANUP_TASKS
    assert idempotency_store._BACKGROUND_CLEANUP_TASKS >= initial_cleanup_tasks
