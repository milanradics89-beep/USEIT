import asyncio
import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from google.api_core.exceptions import Aborted
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_document import AsyncDocumentReference
from google.cloud.firestore_v1.async_transaction import AsyncTransaction

from backend.attestation import AttestationProvider
from backend.firestore_state import FirestoreState


@pytest.mark.asyncio
async def test_challenge_consume_is_single_use_across_instances():
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    try:
        assert await a.check_connection()
        await a.put(key, AttestationProvider.APP_ATTEST, "ios.app", 30)
        records = await asyncio.gather(a.consume(key), b.consume(key))
        assert [record.app_id for record in records if record] == ["ios.app"]
    finally:
        await a.reference("challenge", key).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_expired_challenge_cannot_be_consumed():
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    try:
        await a.put(key, AttestationProvider.APP_ATTEST, "ios.app", 30)
        await a.reference("challenge", key).update({
            "expires_at": datetime.now(timezone.utc) - timedelta(seconds=1),
        })
        assert await b.consume(key) is None
    finally:
        await a.reference("challenge", key).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_rate_limit_admission_is_atomic_across_instances():
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    try:
        grants = await asyncio.gather(a.allow("rate", key, 1), b.allow("rate", key, 1))
        assert sum(allowed for allowed, _delay in grants) == 1
        assert 1 <= max(delay for _allowed, delay in grants) <= 60
    finally:
        await a.reference("quota:rate", key).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_apple_key_creation_and_counter_advance_are_atomic():
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    try:
        assert await a.create(key, b"synthetic-public-key", "ios.app")
        assert not await b.create(key, b"replacement", "other.app")
        assert sorted(await asyncio.gather(a.advance(key, 2), b.advance(key, 2))) == [False, True]
        assert not await a.advance(key, 1)
        assert await b.get(key) == (b"synthetic-public-key", 2, "ios.app")
    finally:
        await a.reference("apple-key", key).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_apple_counter_advance_retries_after_aborted_emulator_commit(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    reference = a.reference("apple-key", key)
    try:
        assert await a.create(key, b"synthetic-public-key", "ios.app")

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
            asyncio.gather(a.advance(key, 2), b.advance(key, 2)),
            timeout=30,
        )

        assert sorted(results) == [False, True]
        assert synchronized_reads >= 3, "the losing transaction must rerun its read callback"
        assert aborted_commits, "the emulator must return a real retryable ABORTED commit"
        assert commit_attempts >= 2
        assert transaction_budgets and all(value == 10 for value in transaction_budgets)
        assert await a.get(key) == (b"synthetic-public-key", 2, "ios.app")
    finally:
        await reference.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_shared_budget_reserves_before_dispatch_and_resets_by_utc_day():
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = "budget-" + uuid.uuid4().hex[:12]
    clients = [AsyncClient(project=project) for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    reference = clients[0].collection("useit_state_v1").document("ai_daily_units")
    try:
        assert not await a.reserve_daily(0, 1)
        assert sorted(await asyncio.gather(a.reserve_daily(5, 5), b.reserve_daily(5, 5))) == [False, True]
        assert not await b.reserve_daily(5, 1)
        await reference.update({"day": "2000-01-01"})
        assert await b.reserve_daily(5, 1)
        assert (await reference.get()).get("used") == 1
    finally:
        await reference.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True])
async def test_quota_bucket_keeps_both_racing_admissions(monkeypatch, existing):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    reference = a.reference("quota:rate", key)
    try:
        # Include an expired event to exercise pruning on the update path.
        if existing:
            await reference.create({
                "events": [datetime.now(timezone.utc) - timedelta(minutes=2)],
            })
        # Force both clients to see the same initial snapshot before either
        # may write. All reads and conditional writes still use the emulator.
        barrier = asyncio.Barrier(2)
        original_get = AsyncDocumentReference.get
        first_reads = 0

        async def synchronized_get(document, *args, **kwargs):
            nonlocal first_reads
            snapshot = await original_get(document, *args, **kwargs)
            if document.path == reference.path and first_reads < 2:
                first_reads += 1
                await asyncio.wait_for(barrier.wait(), timeout=5)
            return snapshot

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        assert await asyncio.gather(a.allow("rate", key, 2), b.allow("rate", key, 2)) == [
            (True, 0), (True, 0),
        ]
        assert len((await reference.get()).get("events")) == 2
        allowed, retry_after = await b.allow("rate", key, 2)
        assert not allowed and 1 <= retry_after <= 60
    finally:
        await reference.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_apple_counter_advance_retries_after_transaction_wrapper_exhaustion(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    client = AsyncClient(project="useit-test")
    state = FirestoreState(client, "test-secret-" * 4)
    key = uuid.uuid4().hex
    reference = state.reference("apple-key", key)
    original_commit = AsyncTransaction._commit
    try:
        assert await state.create(key, b"synthetic-public-key", "ios.app")
        commit_attempts = 0

        async def exhaust_inner_retries(transaction, *args, **kwargs):
            nonlocal commit_attempts
            commit_attempts += 1
            if commit_attempts <= 10:
                raise Aborted("forced inner transaction contention")
            return await original_commit(transaction, *args, **kwargs)

        monkeypatch.setattr(AsyncTransaction, "_commit", exhaust_inner_retries)
        assert await state.advance(key, 2) is True
        assert commit_attempts == 11
        assert await state.get(key) == (b"synthetic-public-key", 2, "ios.app")

        unrelated_attempts = 0

        async def fail_unrelated(transaction, *args, **kwargs):
            nonlocal unrelated_attempts
            unrelated_attempts += 1
            raise ValueError("unrelated application failure")

        monkeypatch.setattr(AsyncTransaction, "_commit", fail_unrelated)
        with pytest.raises(ValueError, match="unrelated application failure"):
            await state.advance(key, 3)
        assert unrelated_attempts == 1, "unrelated ValueError must not trigger the outer retry"
    finally:
        # Restore the real commit method before emulator cleanup. The fail-fast
        # monkeypatch above must not intercept the cleanup delete transaction.
        monkeypatch.setattr(AsyncTransaction, "_commit", original_commit)
        await reference.delete()
        await client.close()
