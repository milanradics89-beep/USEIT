import asyncio
import os
import uuid
from datetime import datetime, timedelta, timezone

from google.api_core.exceptions import Aborted
import pytest
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_document import AsyncDocumentReference

from backend.attestation import AttestationProvider
from backend.firestore_state import FirestoreState


@pytest.mark.asyncio
async def test_security_state_is_atomic_across_instances(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(c, "test-secret-" * 4) for c in clients]
    key = uuid.uuid4().hex
    try:
        assert await a.check_connection()
        await a.put(key, AttestationProvider.APP_ATTEST, "ios.app", 30)
        challenge_ref = a.reference("challenge", key)
        original_get = AsyncDocumentReference.get
        first_reads = 0
        barrier = asyncio.Barrier(2)

        async def synchronized_get(document, *args, **kwargs):
            nonlocal first_reads
            snapshot = await original_get(document, *args, **kwargs)
            if document.path == challenge_ref.path and first_reads < 2:
                first_reads += 1
                await asyncio.wait_for(barrier.wait(), timeout=5)
            return snapshot

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        records = await asyncio.gather(a.consume(key), b.consume(key))
        assert [r.app_id for r in records if r] == ["ios.app"]
        await a.put(key, AttestationProvider.APP_ATTEST, "ios.app", 30)
        await a.reference("challenge", key).update({"expires_at": datetime.now(timezone.utc) - timedelta(seconds=1)})
        assert await b.consume(key) is None
        grants = await asyncio.gather(a.allow("rate", key, 1), b.allow("rate", key, 1))
        assert sum(ok for ok, _delay in grants) == 1
        assert 1 <= max(delay for _ok, delay in grants) <= 60
        assert await a.create(key, b"synthetic-public-key", "ios.app")
        assert not await b.create(key, b"replacement", "other.app")
        assert sorted(await asyncio.gather(a.advance(key, 2), b.advance(key, 2))) == [False, True]
        assert not await a.advance(key, 1)
        assert await b.get(key) == (b"synthetic-public-key", 2, "ios.app")
    finally:
        for kind in ("challenge", "quota:rate", "apple-key"):
            await a.reference(kind, key).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_shared_budget_reserves_before_dispatch_and_resets_by_utc_day(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = "budget-" + uuid.uuid4().hex[:12]
    clients = [AsyncClient(project=project) for _ in range(2)]
    a, b = [FirestoreState(c, "test-secret-" * 4) for c in clients]
    ref = clients[0].collection("useit_state_v1").document("ai_daily_units")
    try:
        assert not await a.reserve_daily(0, 1)
        original_get = AsyncDocumentReference.get
        first_reads = 0
        barrier = asyncio.Barrier(2)

        async def synchronized_get(document, *args, **kwargs):
            nonlocal first_reads
            snapshot = await original_get(document, *args, **kwargs)
            if document.path == ref.path and first_reads < 2:
                first_reads += 1
                await asyncio.wait_for(barrier.wait(), timeout=5)
            return snapshot

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        assert sorted(await asyncio.gather(a.reserve_daily(5, 5), b.reserve_daily(5, 5))) == [False, True]
        assert not await b.reserve_daily(5, 1)
        await ref.update({"day": "2000-01-01"})
        assert await b.reserve_daily(5, 1)
        assert (await ref.get()).get("used") == 1
    finally:
        await ref.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True])
async def test_quota_bucket_keeps_both_racing_admissions(monkeypatch, existing):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(c, "test-secret-" * 4) for c in clients]
    key = uuid.uuid4().hex
    ref = a.reference("quota:rate", key)
    try:
        # Include an expired event to exercise pruning on the update path.
        if existing:
            await ref.create({"events": [datetime.now(timezone.utc) - timedelta(minutes=2)]})
        # Force both clients to see the same initial snapshot before either
        # may write. All reads and conditional writes still use the emulator.
        barrier = asyncio.Barrier(2)
        get = AsyncDocumentReference.get
        first_reads = 0

        async def synchronized_get(doc, *args, **kwargs):
            nonlocal first_reads
            snapshot = await get(doc, *args, **kwargs)
            if doc.path == ref.path and first_reads < 2:
                first_reads += 1
                await asyncio.wait_for(barrier.wait(), timeout=5)
            return snapshot

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        assert await asyncio.gather(a.allow("rate", key, 2), b.allow("rate", key, 2)) == [
            (True, 0), (True, 0),
        ]
        assert len((await ref.get()).get("events")) == 2
        allowed, retry_after = await b.allow("rate", key, 2)
        assert not allowed and 1 <= retry_after <= 60
    finally:
        await ref.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_existing_daily_budget_bucket_preserves_both_racing_reservations(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = "budget-race-" + uuid.uuid4().hex[:12]
    clients = [AsyncClient(project=project) for _ in range(2)]
    a, b = [FirestoreState(c, "test-secret-" * 4) for c in clients]
    ref = clients[0].collection("useit_state_v1").document("ai_daily_units")
    try:
        day = datetime.now(timezone.utc).date().isoformat()
        await ref.set({"day": day, "used": 1})
        original_get = AsyncDocumentReference.get
        first_reads = 0
        barrier = asyncio.Barrier(2)

        async def synchronized_get(document, *args, **kwargs):
            nonlocal first_reads
            snapshot = await original_get(document, *args, **kwargs)
            if document.path == ref.path and first_reads < 2:
                first_reads += 1
                await asyncio.wait_for(barrier.wait(), timeout=5)
            return snapshot

        monkeypatch.setattr(AsyncDocumentReference, "get", synchronized_get)
        results = await asyncio.gather(a.reserve_daily(4, 1), b.reserve_daily(4, 2))
        assert results == [True, True]
        assert (await ref.get()).get("used") == 4
    finally:
        await ref.delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_allow_many_does_not_partially_debit_when_either_quota_is_full(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    shared_full = uuid.uuid4().hex
    discovery_full = uuid.uuid4().hex
    try:
        assert await a.allow("rate", shared_full, 1) == (True, 0)
        allowed, retry_after = await b.allow_many(
            [("product-discovery-rate", 1), ("rate", 1)],
            shared_full,
        )
        assert not allowed and 1 <= retry_after <= 60
        discovery_ref = a.reference("quota:product-discovery-rate", shared_full)
        assert not (await discovery_ref.get()).exists
        assert await b.allow("product-discovery-rate", shared_full, 1) == (True, 0)

        assert await a.allow("product-discovery-rate", discovery_full, 1) == (True, 0)
        allowed, retry_after = await b.allow_many(
            [("product-discovery-rate", 1), ("rate", 1)],
            discovery_full,
        )
        assert not allowed and 1 <= retry_after <= 60
        shared_ref = a.reference("quota:rate", discovery_full)
        assert not (await shared_ref.get()).exists
        assert await b.allow("rate", discovery_full, 1) == (True, 0)
    finally:
        for host in (shared_full, discovery_full):
            for namespace in ("rate", "product-discovery-rate"):
                await a.reference("quota:" + namespace, host).delete()
        for client in clients:
            client.close()


@pytest.mark.asyncio
async def test_allow_many_is_atomic_across_independent_firestore_instances(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    clients = [AsyncClient(project="useit-test") for _ in range(2)]
    a, b = [FirestoreState(client, "test-secret-" * 4) for client in clients]
    key = uuid.uuid4().hex
    quotas = [("product-discovery-rate", 1), ("rate", 1)]
    try:
        results = await asyncio.gather(a.allow_many(quotas, key), b.allow_many(quotas, key))
        assert sum(allowed for allowed, _retry in results) == 1
        for namespace, _limit in quotas:
            snapshot = await a.reference("quota:" + namespace, key).get()
            assert snapshot.exists
            assert len(snapshot.get("events")) == 1
    finally:
        for namespace, _limit in quotas:
            await a.reference("quota:" + namespace, key).delete()
        for client in clients:
            client.close()



@pytest.mark.asyncio
async def test_allow_many_retries_aborted_transactional_reads_with_fresh_transaction(monkeypatch):
    if not os.getenv("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    client = AsyncClient(project="useit-test")
    state = FirestoreState(client, "test-secret-" * 4)
    key = uuid.uuid4().hex
    namespaces = ("product-discovery-rate", "rate")
    original_get = AsyncDocumentReference.get
    aborted_reads = 0
    transactions = []

    async def abort_first_transactional_read(document, *args, **kwargs):
        nonlocal aborted_reads
        transaction = kwargs.get("transaction")
        if transaction is not None:
            transactions.append(transaction)
            if aborted_reads == 0:
                aborted_reads += 1
                raise Aborted("transient transactional read conflict")
        return await original_get(document, *args, **kwargs)

    monkeypatch.setattr(AsyncDocumentReference, "get", abort_first_transactional_read)
    try:
        assert await state.allow_many([(name, 2) for name in namespaces], key) == (True, 0)
        assert aborted_reads == 1
        assert len(transactions) >= 2
        assert transactions[0] is not transactions[1]
        for namespace in namespaces:
            snapshot = await state.reference("quota:" + namespace, key).get()
            assert snapshot.exists
            assert len(snapshot.get("events")) == 1
    finally:
        for namespace in namespaces:
            await state.reference("quota:" + namespace, key).delete()
        client.close()
