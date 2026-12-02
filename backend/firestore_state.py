"""Instance-independent security state for new Firestore deployments."""
import asyncio
import hashlib
import hmac
import math
from datetime import datetime, timedelta, timezone

from google.api_core.exceptions import Aborted, AlreadyExists, FailedPrecondition, NotFound
from google.cloud.firestore_v1.async_transaction import async_transactional

from backend.idempotency_store import FirestoreIdempotencyStore
from backend.attestation import AttestationProvider
from backend.attestation_store import ChallengeRecord


class _RetryableTransactionalReadConflict(Exception):
    """A transactional read conflict that needs a fresh outer transaction."""


class FirestoreState:
    def __init__(self, client, secret: str):
        self._probe = FirestoreIdempotencyStore(client, secret, collection="useit_state_v1")
        self.client = client
        self.secret = secret.encode()
        if len(self.secret) < 32:
            raise ValueError("Firestore state requires a stable secret of at least 32 bytes.")

    async def check_connection(self):
        return await self._probe.check_connection()

    def reference(self, kind, key):
        digest = hmac.new(self.secret, f"{kind}\0{key}".encode(), hashlib.sha256).hexdigest()
        return self.client.collection("useit_state_v1").document(digest)

    async def put(self, challenge, provider, app_id, ttl_seconds):
        await self.reference("challenge", challenge).create({
            "provider": provider.value, "app_id": app_id,
            "expires_at": datetime.now(timezone.utc) + timedelta(seconds=ttl_seconds),
        })

    async def consume(self, challenge):
        ref = self.reference("challenge", challenge)
        for attempt in range(5):
            snap = await ref.get()
            if not snap.exists:
                return None

            row = snap.to_dict() or {}
            expires_at = row.get("expires_at")
            valid = isinstance(expires_at, datetime) and expires_at > snap.read_time
            try:
                await ref.delete(
                    option=self.client.write_option(last_update_time=snap.update_time),
                    retry=None,
                )
            except NotFound:
                return None
            except FailedPrecondition:
                if attempt == 4:
                    raise
                await asyncio.sleep(0.01 * 2**attempt)
                continue

            if not valid:
                return None
            return ChallengeRecord(AttestationProvider(row["provider"]), row["app_id"])
        return None

    async def allow(self, namespace, host, limit):
        ref = self.reference("quota:" + namespace, host)

        # Compare-and-swap avoids two readers holding transactions open while
        # both try to upgrade to a write lock on the same hot bucket.
        for attempt in range(5):
            snap = await ref.get()
            now = snap.read_time
            cutoff = now - timedelta(seconds=60)
            recent = [t for t in (snap.to_dict() or {}).get("events", []) if t > cutoff]
            if len(recent) >= limit:
                return False, max(1, math.ceil((recent[0] - cutoff).total_seconds()))
            bucket = {"events": [*recent, now], "expires_at": now + timedelta(seconds=60)}
            try:
                if snap.exists:
                    version = self.client.write_option(last_update_time=snap.update_time)
                    await ref.update(bucket, option=version, retry=None)
                else:
                    await ref.create(bucket, retry=None)
            except (AlreadyExists, FailedPrecondition, NotFound):
                # Another writer won or TTL removed the old version. Only
                # retry definite conflicts, never an ambiguous write failure.
                if attempt == 4:
                    raise
                await asyncio.sleep(0.01 * 2**attempt)
            else:
                return True, 0


    async def allow_many(self, quotas, host):
        """Atomically admit a request against every supplied per-host quota."""
        normalized = tuple(quotas)
        if not normalized:
            return True, 0
        if (
            any(
                not isinstance(namespace, str)
                or not namespace
                or type(limit) is not int
                or limit < 1
                for namespace, limit in normalized
            )
            or len({namespace for namespace, _limit in normalized}) != len(normalized)
        ):
            raise ValueError("Invalid rate-limit quota set.")

        references = [
            self.reference("quota:" + namespace, host)
            for namespace, _limit in normalized
        ]

        @async_transactional
        async def admit(transaction):
            snapshots = []
            for reference in references:
                try:
                    snapshots.append(await reference.get(transaction=transaction))
                except Aborted as exc:
                    # The SDK retries commit conflicts, but a read conflict escapes
                    # the transactional callback. Mark only this case for a fresh
                    # outer transaction; validation errors must remain terminal.
                    raise _RetryableTransactionalReadConflict from exc

            now = snapshots[0].read_time
            cutoff = now - timedelta(seconds=60)
            recent_buckets = []
            for (_namespace, limit), snapshot in zip(normalized, snapshots):
                row = snapshot.to_dict() or {}
                events = row.get("events", [])
                if not isinstance(events, list) or any(not isinstance(event, datetime) for event in events):
                    raise ValueError("Invalid Firestore rate-limit bucket.")
                recent = [event for event in events if event > cutoff]
                if len(recent) >= limit:
                    return False, max(1, math.ceil((recent[0] - cutoff).total_seconds()))
                recent_buckets.append(recent)

            # Every read and limit check completes before the first write. The
            # Firestore transaction commits all namespace debits or none.
            for reference, snapshot, recent in zip(references, snapshots, recent_buckets):
                bucket = {
                    "events": [*recent, now],
                    "expires_at": now + timedelta(seconds=60),
                }
                if snapshot.exists:
                    transaction.update(reference, bucket)
                else:
                    transaction.set(reference, bucket)
            return True, 0

        # Let the pinned SDK retry commit-phase conflicts within each transaction.
        # A transactional-read Aborted escapes the callback, so retry only that
        # explicitly tagged case with a fresh transaction. Never retry validation
        # ValueErrors or turn an exhausted commit conflict into a fresh claim.
        for attempt in range(5):
            try:
                return await admit(self.client.transaction(max_attempts=5))
            except _RetryableTransactionalReadConflict as exc:
                if attempt == 4:
                    raise exc.__cause__ from exc
                await asyncio.sleep(0.01 * 2**attempt)
            except ValueError as exc:
                # The SDK wraps an exhausted commit-phase Aborted in ValueError.
                # Restore the original Firestore error without retrying beyond the
                # SDK's five bounded commit attempts.
                if not isinstance(exc.__cause__, Aborted):
                    raise
                raise exc.__cause__ from exc
        raise RuntimeError("Firestore quota transaction exhausted without a result.")

    async def reserve_daily(self, limit: int, units: int) -> bool:
        if type(units) is not int or type(limit) is not int or units <= 0 or limit < 0:
            raise ValueError("Invalid budget.")
        # A document-version precondition makes the shared UTC-day budget atomic
        # across independent instances without holding a transaction lock.
        ref = self.client.collection("useit_state_v1").document("ai_daily_units")
        for attempt in range(5):
            snap = await ref.get()
            day = snap.read_time.astimezone(timezone.utc).date().isoformat()
            row = snap.to_dict() or {}
            if row.get("day") == day:
                used = row.get("used")
                if type(used) is not int or used < 0:
                    return False
            else:
                used = 0
            if used + units > limit:
                return False

            bucket = {"day": day, "used": used + units}
            try:
                if snap.exists:
                    await ref.update(
                        bucket,
                        option=self.client.write_option(last_update_time=snap.update_time),
                        retry=None,
                    )
                else:
                    await ref.create(bucket, retry=None)
            except (AlreadyExists, FailedPrecondition, NotFound):
                if attempt == 4:
                    raise
                await asyncio.sleep(0.01 * 2**attempt)
            else:
                return True
        return False

    async def create(self, key_id, public_key_der, app_id):
        try:
            await self.reference("apple-key", key_id).create({
                "public_key": public_key_der, "app_id": app_id, "counter": 0,
            })
        except AlreadyExists:
            return False
        return True

    async def get(self, key_id):
        snap = await self.reference("apple-key", key_id).get()
        if not snap.exists:
            return None
        row = snap.to_dict()
        return row["public_key"], row["counter"], row["app_id"]

    async def advance(self, key_id, counter):
        ref = self.reference("apple-key", key_id)

        # A document-version precondition is an atomic compare-and-set. It avoids
        # holding a transaction lock while independent instances advance the same
        # App Attest counter, while preserving strictly monotonic updates.
        for attempt in range(5):
            snap = await ref.get()
            if not snap.exists:
                return False
            current_counter = snap.get("counter")
            if type(counter) is not int or type(current_counter) is not int or counter <= current_counter:
                return False

            version = self.client.write_option(last_update_time=snap.update_time)
            try:
                await ref.update({"counter": counter}, option=version, retry=None)
            except NotFound:
                # The enrolled key was removed after the read; never recreate it.
                return False
            except FailedPrecondition:
                # A competing instance changed the document. Re-read and either
                # reject a stale counter or retry against the new version.
                if attempt == 4:
                    raise
                await asyncio.sleep(0.01 * 2**attempt)
            else:
                return True

        return False
