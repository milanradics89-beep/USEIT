from __future__ import annotations

import asyncio
import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from google.api_core.exceptions import Aborted
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_document import AsyncDocumentReference
from google.cloud.firestore_v1.async_transaction import AsyncTransaction

from backend import idempotency_store as idempotency_store_module
from backend.idempotency_store import (
    FirestoreIdempotencyStore,
    IdempotencyDecision,
)

SECRET = "test-only-idempotency-secret-32-bytes-minimum"


def test_minimum_safe_idempotency_ttl_covers_global_and_provider_deadlines():
    from backend.idempotency_store import minimum_safe_idempotency_ttl_seconds

    assert minimum_safe_idempotency_ttl_seconds(45.0) == 75
    assert minimum_safe_idempotency_ttl_seconds(35.0) == 65
    assert minimum_safe_idempotency_ttl_seconds(300.0) == 330
    assert minimum_safe_idempotency_ttl_seconds(1.0) == 60


@pytest.mark.parametrize("value", [0, -1, float("nan"), float("inf"), "not-a-number", None])
def test_minimum_safe_idempotency_ttl_rejects_invalid_operation_deadlines(value):
    from backend.idempotency_store import minimum_safe_idempotency_ttl_seconds

    with pytest.raises(ValueError, match="finite positive number"):
        minimum_safe_idempotency_ttl_seconds(value)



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
async def test_outer_retry_uses_fresh_transactions_and_is_bounded():
    class FakeTransaction:
        pass

    class FakeClient:
        def __init__(self):
            self.transactions = []

        def transaction(self, **kwargs):
            assert kwargs == {"max_attempts": 10}
            transaction = FakeTransaction()
            self.transactions.append(transaction)
            return transaction

    client = FakeClient()
    store = FirestoreIdempotencyStore(client, SECRET)
    attempts = 0

    async def succeeds_after_wrapper_exhaustion(transaction):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            try:
                raise Aborted("forced wrapper exhaustion")
            except Aborted as cause:
                raise ValueError("transaction wrapper exhausted") from cause
        return transaction

    result = await store._run_transaction_with_outer_retry(succeeds_after_wrapper_exhaustion)
    assert attempts == 2
    assert result is client.transactions[1]
    assert len(client.transactions) == 2
    assert client.transactions[0] is not client.transactions[1]


@pytest.mark.asyncio
async def test_outer_retry_stops_after_three_exhausted_wrappers():
    class FakeClient:
        def __init__(self):
            self.transactions = []

        def transaction(self, **kwargs):
            transaction = object()
            self.transactions.append(transaction)
            return transaction

    client = FakeClient()
    store = FirestoreIdempotencyStore(client, SECRET)
    attempts = 0

    async def always_exhausts(transaction):
        nonlocal attempts
        attempts += 1
        try:
            raise Aborted("forced sustained contention")
        except Aborted as cause:
            raise ValueError("transaction wrapper exhausted") from cause

    with pytest.raises(ValueError, match="transaction wrapper exhausted") as exhausted:
        await store._run_transaction_with_outer_retry(always_exhausts)

    assert isinstance(exhausted.value.__cause__, Aborted)
    assert attempts == 3
    assert len(client.transactions) == 3
    assert len({id(transaction) for transaction in client.transactions}) == 3


@pytest.mark.asyncio
async def test_outer_retry_does_not_retry_unrelated_value_errors():
    class FakeClient:
        def __init__(self):
            self.transactions = []

        def transaction(self, **kwargs):
            transaction = object()
            self.transactions.append(transaction)
            return transaction

    client = FakeClient()
    store = FirestoreIdempotencyStore(client, SECRET)
    attempts = 0

    async def fail_application_validation(transaction):
        nonlocal attempts
        attempts += 1
        raise ValueError("invalid application state")

    with pytest.raises(ValueError, match="invalid application state"):
        await store._run_transaction_with_outer_retry(fail_application_validation)

    assert attempts == 1
    assert len(client.transactions) == 1


@pytest.mark.asyncio
async def test_claim_refreshes_expiry_on_a_fresh_outer_transaction_attempt(monkeypatch):
    first_time = datetime(2026, 12, 15, 12, 0, tzinfo=timezone.utc)
    times = iter([first_time, first_time + timedelta(seconds=59)])
    writes = []
    attempts = 0

    class FakeSnapshot:
        exists = False

        def to_dict(self):
            return {}

    class FakeReference:
        async def get(self, *, transaction):
            return FakeSnapshot()

    class FakeCollection:
        def document(self, document_id):
            return FakeReference()

    class FakeTransaction:
        def set(self, reference, data):
            writes.append(dict(data))

    class FakeClient:
        def collection(self, name):
            return FakeCollection()

        def transaction(self, **kwargs):
            assert kwargs == {"max_attempts": 10}
            return FakeTransaction()

    def fake_async_transactional(callback):
        async def execute(transaction):
            nonlocal attempts
            result = await callback(transaction)
            attempts += 1
            if attempts == 1:
                try:
                    raise Aborted("forced wrapper exhaustion after callback")
                except Aborted as cause:
                    raise ValueError("transaction wrapper exhausted") from cause
            return result
        return execute

    monkeypatch.setattr(idempotency_store_module, "async_transactional", fake_async_transactional)
    store = FirestoreIdempotencyStore(
        FakeClient(),
        SECRET,
        ttl_seconds=60,
        clock=lambda: next(times),
    )
    result = await store.claim(f"analysis-{uuid.uuid4().hex}", b"payload")

    assert result.decision is IdempotencyDecision.CLAIMED
    assert attempts == 2
    assert len(writes) == 2
    assert writes[0]["created_at"] == first_time
    assert writes[1]["created_at"] == first_time + timedelta(seconds=59)
    assert writes[1]["expires_at"] == first_time + timedelta(seconds=119)
    assert writes[1]["expires_at"] > writes[0]["expires_at"]


@pytest.mark.asyncio
async def test_concurrent_claims_from_independent_clients_allow_exactly_one_winner():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b'{"scene":"synthetic","imageFingerprint":"not-an-image"}'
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
async def test_idempotency_claim_retries_after_aborted_emulator_commit(monkeypatch):
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b'{"scene":"synthetic","imageFingerprint":"retry-test"}'
    reference = first_client.collection(collection).document(first.document_id_for_key(key))
    try:
        barrier = asyncio.Barrier(2)
        original_get = AsyncDocumentReference.get
        original_transaction = AsyncClient.transaction
        original_commit = AsyncTransaction._commit
        synchronized_reads = 0
        transaction_budgets = []
        commit_attempts = 0
        aborted_commits = []

        async def synchronized_get(document, *args, **kwargs):
            nonlocal synchronized_reads
            snapshot = await original_get(document, *args, **kwargs)
            if (
                document.path == reference.path
                and kwargs.get("transaction") is not None
            ):
                synchronized_reads += 1
                if synchronized_reads <= 2:
                    await asyncio.wait_for(barrier.wait(), timeout=10)
            return snapshot

        def record_transaction(client, *args, **kwargs):
            transaction_budgets.append(kwargs.get("max_attempts"))
            return original_transaction(client, *args, **kwargs)

        async def record_commit(transaction, *args, **kwargs):
            nonlocal commit_attempts
            commit_attempts += 1
            try:
                return await original_commit(transaction, *args, **kwargs)
            except Aborted as error:
                aborted_commits.append(error)
                raise

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        monkeypatch.setattr(AsyncClient, "transaction", record_transaction)
        monkeypatch.setattr(AsyncTransaction, "_commit", record_commit)

        results = await asyncio.wait_for(
            asyncio.gather(first.claim(key, payload), second.claim(key, payload)),
            timeout=30,
        )

        assert sorted(result.decision.value for result in results) == ["claimed", "duplicate"]
        assert synchronized_reads >= 3, "the losing claim must rerun its transaction callback"
        assert aborted_commits, "the emulator must return a real retryable ABORTED commit"
        assert commit_attempts >= 2
        assert transaction_budgets and all(value == 10 for value in transaction_budgets)
        winner = next(result for result in results if result.decision is IdempotencyDecision.CLAIMED)
        assert winner.claim is not None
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
async def test_provider_outcome_unknown_remains_blocked_until_expiry():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"provider-may-have-processed"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await first.mark_outcome_unknown(claimed.claim) is True
        assert (await second.claim(key, payload)).decision is IdempotencyDecision.DUPLICATE
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_pre_provider_failure_can_release_claim_for_a_safe_retry():
    collection, first_client, second_client, first, second = await _new_pair()
    key = f"analysis-{uuid.uuid4().hex}"
    payload = b"provider-not-started"
    try:
        claimed = await first.claim(key, payload)
        assert claimed.claim is not None
        assert await first.release_before_provider_start(claimed.claim) is True
        retried = await second.claim(key, payload)
        assert retried.decision is IdempotencyDecision.CLAIMED
    finally:
        await _close_pair(collection, first_client, second_client)


@pytest.mark.asyncio
async def test_expired_record_can_be_reclaimed_without_waiting_for_ttl_cleanup():
    initial_time = datetime(2026, 11, 24, 12, 0, tzinfo=timezone.utc)
    collection, first_client, second_client, first, second = await _new_pair(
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
    payload = b"expired-record"
    try:
        first_claim = await first.claim(key, payload)
        assert first_claim.decision is IdempotencyDecision.CLAIMED
        second_claim = await second.claim(key, payload)
        assert second_claim.decision is IdempotencyDecision.CLAIMED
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
            "expires_at",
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
