from __future__ import annotations

import asyncio
import hashlib
import hmac
import logging
import re
import secrets
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import StrEnum
from typing import Callable

from google.api_core.exceptions import AlreadyExists, FailedPrecondition, NotFound
from google.cloud.firestore_v1 import DELETE_FIELD
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_transaction import async_transactional

DEFAULT_IDEMPOTENCY_TTL_SECONDS = 600
MIN_IDEMPOTENCY_TTL_SECONDS = 60
MAX_IDEMPOTENCY_TTL_SECONDS = 3_600
COMPLETION_CONFIRM_TIMEOUT_SECONDS = 2.5
COMPLETION_POLL_TIMEOUT_SECONDS = 1.0
COMPLETION_FINAL_READ_RESERVE_SECONDS = 0.5
COMPLETION_SETTLEMENT_TIMEOUT_SECONDS = 2.0
COMPLETION_SETTLEMENT_TOTAL_TIMEOUT_SECONDS = (
    COMPLETION_SETTLEMENT_TIMEOUT_SECONDS + COMPLETION_CONFIRM_TIMEOUT_SECONDS + 0.5
)
DEFAULT_IDEMPOTENCY_COLLECTION = "analysis_idempotency_v1"
DEFAULT_REPLAY_BARRIER_COLLECTION_SUFFIX = "_replay_barrier_v1"
_IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{16,128}$")
_COLLECTION_RE = re.compile(r"^[a-z][a-z0-9_]{0,62}$")
_HMAC_DIGEST_RE = re.compile(r"^[0-9a-f]{64}$")
_LEASE_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")


def _is_hmac_digest(value: object) -> bool:
    return isinstance(value, str) and _HMAC_DIGEST_RE.fullmatch(value) is not None


def _is_lease_token(value: object) -> bool:
    return isinstance(value, str) and _LEASE_TOKEN_RE.fullmatch(value) is not None


def _has_retryable_release_evidence(data: dict[str, object]) -> bool:
    """A retryable claim is reusable only with both persisted HMAC proofs."""
    return _is_hmac_digest(data.get("request_hash")) and _is_hmac_digest(
        data.get("pre_provider_release_fingerprint")
    )


def _has_valid_completed_expiry_evidence(data: dict[str, object]) -> bool:
    """A completed claim may expire only with a valid request digest and optional completion proof."""
    if not _is_hmac_digest(data.get("request_hash")):
        return False
    if "completion_fingerprint" in data and not _is_hmac_digest(data.get("completion_fingerprint")):
        return False
    return True


class IdempotencyDecision(StrEnum):
    CLAIMED = "claimed"
    DUPLICATE = "duplicate"
    PAYLOAD_MISMATCH = "payload_mismatch"


@dataclass(frozen=True)
class IdempotencyClaim:
    document_id: str
    lease_token: str


@dataclass(frozen=True)
class IdempotencyClaimResult:
    decision: IdempotencyDecision
    claim: IdempotencyClaim | None = None


def _consume_release_cleanup(task: asyncio.Task[bool]) -> None:
    try:
        task.result()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Pre-provider idempotency release cleanup failed after caller exit (exception_type=%s)",
            type(exc).__name__,
        )


_BACKGROUND_CLEANUP_TASKS: set[asyncio.Task] = set()


def _retain_background_cleanup(
    task: asyncio.Task,
    callback: Callable[[asyncio.Task], None],
) -> None:
    """Keep detached cleanup alive until its result has been consumed."""
    _BACKGROUND_CLEANUP_TASKS.add(task)

    def finish(completed: asyncio.Task) -> None:
        _BACKGROUND_CLEANUP_TASKS.discard(completed)
        callback(completed)

    task.add_done_callback(finish)

def _consume_pending_claim_write(task: asyncio.Task) -> None:
    try:
        task.result()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Interrupted pre-provider Firestore claim write ended without acknowledgement (exception_type=%s)",
            type(exc).__name__,
        )


def _consume_claim_recovery(task: asyncio.Task[bool], claim_fingerprint: str) -> None:
    try:
        recovered = task.result()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Interrupted pre-provider idempotency claim recovery failed (exception_type=%s)",
            type(exc).__name__,
        )
        return
    if not recovered:
        logging.getLogger(__name__).warning(
            "Interrupted pre-provider idempotency claim remains fail-closed for reconciliation (claim_fingerprint=%s)",
            claim_fingerprint,
        )


async def release_claim_before_provider_start(
    store,
    claim: IdempotencyClaim,
    *,
    attempts: int = 3,
    timeout_seconds: float = 3.0,
) -> bool:
    """Release a pre-provider claim with bounded retries and cancellation shielding.

    This helper is only for paths that have not dispatched a billable provider call.
    The store method remains lease-checked; a changed lease is never deleted.
    """
    async def release_with_retry() -> bool:
        for attempt in range(attempts):
            try:
                return await store.release_before_provider_start(claim)
            except Exception:
                if attempt + 1 >= attempts:
                    raise
                await asyncio.sleep(0.05 * (2 ** attempt))
        return False

    cleanup = asyncio.create_task(release_with_retry())
    try:
        released = await asyncio.wait_for(asyncio.shield(cleanup), timeout=timeout_seconds)
    except asyncio.CancelledError:
        _retain_background_cleanup(cleanup, _consume_release_cleanup)
        raise
    except asyncio.TimeoutError:
        _retain_background_cleanup(cleanup, _consume_release_cleanup)
        logging.getLogger(__name__).warning("Pre-provider idempotency release exceeded its bounded cleanup window")
        return False
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Pre-provider idempotency release failed (exception_type=%s)",
            type(exc).__name__,
        )
        return False

    if not released:
        logging.getLogger(__name__).warning("Pre-provider idempotency release was not confirmed because claim ownership changed")
    return released

def _consume_outcome_cleanup(task: asyncio.Task[bool], operation: str) -> None:
    try:
        task.result()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Ambiguous %s outcome could not be retained after caller exit (exception_type=%s)",
            operation,
            type(exc).__name__,
        )


async def _await_shielded_task(
    task: asyncio.Task[bool],
    *,
    timeout_seconds: float,
    operation: str,
) -> bool:
    """Bound the caller's wait without cancelling a Firestore settlement task."""
    callback = lambda completed: _consume_outcome_cleanup(completed, operation)
    try:
        return await asyncio.wait_for(asyncio.shield(task), timeout=timeout_seconds)
    except asyncio.CancelledError:
        _retain_background_cleanup(task, callback)
        raise
    except asyncio.TimeoutError:
        _retain_background_cleanup(task, callback)
        raise


async def _retain_claim_after_ambiguous_outcome(
    store,
    claim: IdempotencyClaim,
    *,
    operation: str,
    timeout_seconds: float,
) -> bool:
    """Keep a request key blocked when an external operation may have committed.

    The lease-checked terminal write is shielded so request cancellation cannot
    cancel the cleanup that prevents a duplicate billable operation.
    """
    cleanup = asyncio.create_task(store.mark_outcome_unknown(claim))
    callback = lambda task: _consume_outcome_cleanup(task, operation)
    try:
        retained = await asyncio.wait_for(asyncio.shield(cleanup), timeout=timeout_seconds)
    except asyncio.CancelledError:
        _retain_background_cleanup(cleanup, callback)
        raise
    except asyncio.TimeoutError:
        _retain_background_cleanup(cleanup, callback)
        logging.getLogger(__name__).warning(
            "Ambiguous %s outcome retention exceeded its bounded cleanup window",
            operation,
        )
        return False
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Ambiguous %s outcome could not be retained (exception_type=%s)",
            operation,
            type(exc).__name__,
        )
        return False

    if not retained:
        logging.getLogger(__name__).warning(
            "Ambiguous %s claim was not retained because ownership changed",
            operation,
        )
    return retained


async def retain_claim_after_ambiguous_budget_reservation(
    store,
    claim: IdempotencyClaim,
    *,
    timeout_seconds: float = 3.0,
) -> bool:
    """Keep a key blocked when a budget reservation acknowledgement is uncertain."""
    return await _retain_claim_after_ambiguous_outcome(
        store,
        claim,
        operation="budget reservation",
        timeout_seconds=timeout_seconds,
    )


async def retain_claim_after_ambiguous_provider_execution(
    store,
    claim: IdempotencyClaim,
    *,
    timeout_seconds: float = 3.0,
) -> bool:
    """Keep a key blocked when provider execution is interrupted or uncertain."""
    return await _retain_claim_after_ambiguous_outcome(
        store,
        claim,
        operation="provider execution",
        timeout_seconds=timeout_seconds,
    )


def _consume_completion_settlement(task: asyncio.Task[bool]) -> None:
    try:
        completed = task.result()
    except asyncio.CancelledError:
        return
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Completed idempotency settlement failed after caller exit (exception_type=%s)",
            type(exc).__name__,
        )
        return
    if not completed:
        logging.getLogger(__name__).warning(
            "Completed idempotency settlement was not confirmed after caller exit"
        )


async def settle_completed_claim(
    store,
    claim: IdempotencyClaim,
    *,
    timeout_seconds: float = COMPLETION_SETTLEMENT_TOTAL_TIMEOUT_SECONDS,
) -> bool:
    """Finish and confirm a successful provider operation despite request cancellation.

    The provider result has already been accepted. Keep the bounded Firestore
    completion/confirmation sequence alive if the HTTP caller disconnects, so
    cancellation cannot strand a successful operation in a transient processing
    state. A timeout is fail-closed; the retained task may still confirm completion.
    """
    async def settle() -> bool:
        try:
            completed = await store.mark_completed(claim)
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "Idempotency completion failed (exception_type=%s)",
                type(exc).__name__,
            )
            completed = False
        if not completed:
            try:
                completed = await store.confirm_completed(claim)
            except Exception as exc:
                logging.getLogger(__name__).warning(
                    "Idempotency completion confirmation failed (exception_type=%s)",
                    type(exc).__name__,
                )
                completed = False
        return completed

    settlement = asyncio.create_task(settle())
    try:
        return await asyncio.wait_for(
            asyncio.shield(settlement),
            timeout=timeout_seconds,
        )
    except asyncio.CancelledError:
        _retain_background_cleanup(settlement, _consume_completion_settlement)
        raise
    except asyncio.TimeoutError:
        _retain_background_cleanup(settlement, _consume_completion_settlement)
        logging.getLogger(__name__).warning(
            "Completed idempotency settlement exceeded its bounded caller wait"
        )
        return False

def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


class FirestoreIdempotencyStore:
    """Atomic, cross-client request claims backed by conditional Firestore writes.

    Only HMAC digests and lifecycle metadata are persisted. Raw idempotency keys,
    request bodies, image data, prompts and model responses are never stored.
    Processing and outcome-unknown claims deliberately have no TTL field.
    Completed and confirmed pre-provider retryable claims have bounded expiry;
    Firestore TTL is cleanup only, and completed claims check expires_at transactionally.
    """

    def __init__(
        self,
        client: AsyncClient,
        secret: str,
        *,
        ttl_seconds: int = DEFAULT_IDEMPOTENCY_TTL_SECONDS,
        collection: str = DEFAULT_IDEMPOTENCY_COLLECTION,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        secret_bytes = secret.encode("utf-8") if isinstance(secret, str) else b""
        if len(secret_bytes) < 32:
            raise ValueError("Idempotency secret must contain at least 32 UTF-8 bytes.")
        if type(ttl_seconds) is not int or not MIN_IDEMPOTENCY_TTL_SECONDS <= ttl_seconds <= MAX_IDEMPOTENCY_TTL_SECONDS:
            raise ValueError("Idempotency TTL must be between 60 and 3600 seconds.")
        if not _COLLECTION_RE.fullmatch(collection):
            raise ValueError("Idempotency collection name is invalid.")
        self._client = client
        self._secret = secret_bytes
        self._ttl_seconds = ttl_seconds
        self._collection = collection
        self._legacy_replay_barrier_collection = f"{collection[:40]}{DEFAULT_REPLAY_BARRIER_COLLECTION_SUFFIX}"
        if collection == DEFAULT_IDEMPOTENCY_COLLECTION:
            self._replay_barrier_collection = self._legacy_replay_barrier_collection
        else:
            collection_fingerprint = hashlib.sha256(collection.encode("utf-8")).hexdigest()[:16]
            self._replay_barrier_collection = (
                f"{collection}_{collection_fingerprint}{DEFAULT_REPLAY_BARRIER_COLLECTION_SUFFIX}"
            )
        self._clock = clock
        # One private probe document per store instance avoids cross-instance
        # collisions while keeping failed cleanup bounded to one non-user record.
        self._health_probe_document_id = f"__health__{secrets.token_hex(16)}"
        self._health_probe_lock = asyncio.Lock()
        self._write_capability_verified = False

    def _digest(self, purpose: bytes, value: bytes) -> str:
        return hmac.new(self._secret, purpose + b"\0" + value, hashlib.sha256).hexdigest()

    @staticmethod
    def _validate_key(key: str) -> bytes:
        if not isinstance(key, str) or not _IDEMPOTENCY_KEY_RE.fullmatch(key):
            raise ValueError("Idempotency-Key must contain 16-128 safe ASCII characters.")
        return key.encode("ascii")

    def document_id_for_key(self, key: str) -> str:
        """Return the non-reversible document ID; useful for diagnostics and tests."""
        return self._digest(b"useit:idempotency-key:v1", self._validate_key(key))

    async def check_replay_barrier(
        self,
        key: str,
        request_payload: bytes,
    ) -> IdempotencyDecision | None:
        """Return a fail-closed decision for a durable uncertain-outcome barrier.

        Barrier documents live outside the TTL-managed claim collection and are
        keyed by the same non-reversible idempotency digest. A malformed barrier
        blocks every payload; a valid stored request digest distinguishes reuse
        with a different payload without storing the raw key or request.
        """
        key_bytes = self._validate_key(key)
        if not isinstance(request_payload, bytes) or not request_payload:
            raise ValueError("Idempotency request fingerprint must be non-empty bytes.")
        document_id = self._digest(b"useit:idempotency-key:v1", key_bytes)
        request_hash = self._digest(b"useit:request-fingerprint:v1", request_payload)
        for collection_name in dict.fromkeys(
            (self._replay_barrier_collection, self._legacy_replay_barrier_collection)
        ):
            reference = self._client.collection(collection_name).document(document_id)
            snapshot = await asyncio.wait_for(reference.get(), timeout=5.0)
            if not snapshot.exists:
                continue
            barrier = snapshot.to_dict() or {}
            stored_hash = barrier.get("request_hash")
            if _is_hmac_digest(stored_hash) and not hmac.compare_digest(stored_hash, request_hash):
                return IdempotencyDecision.PAYLOAD_MISMATCH
            return IdempotencyDecision.DUPLICATE
        return None

    def _now(self) -> datetime:
        value = self._clock()
        if not isinstance(value, datetime) or value.tzinfo is None:
            raise ValueError("Idempotency clock must return a timezone-aware datetime.")
        return value.astimezone(timezone.utc)

    def _schedule_interrupted_claim_recovery(
        self,
        reference,
        claim: IdempotencyClaim,
        request_hash: str,
        *,
        pending_write: asyncio.Task | None = None,
        predecessor_update_time: datetime | None = None,
    ) -> None:
        if pending_write is not None:
            # Keep the shielded write alive even if the recovery poll window ends.
            # Its completion is consumed and logged without exposing request data.
            _retain_background_cleanup(pending_write, _consume_pending_claim_write)
        cleanup = asyncio.create_task(
            self._recover_interrupted_claim_acquisition(
                reference,
                claim,
                request_hash,
                pending_write=pending_write,
                predecessor_update_time=predecessor_update_time,
            )
        )
        _retain_background_cleanup(cleanup, lambda task: _consume_claim_recovery(task, claim.document_id[:16]))

    async def _recover_interrupted_claim_acquisition(
        self,
        reference,
        claim: IdempotencyClaim,
        request_hash: str,
        *,
        pending_write: asyncio.Task | None = None,
        predecessor_update_time: datetime | None = None,
    ) -> bool:
        if pending_write is not None:
            try:
                await asyncio.wait_for(asyncio.shield(pending_write), timeout=2.0)
            except asyncio.TimeoutError:
                # The RPC may still commit after its local deadline. Keep the task
                # strongly referenced and continue checking for this exact lease.
                pass
            except asyncio.CancelledError:
                if not pending_write.cancelled():
                    raise
            except Exception:
                # The acknowledgement is ambiguous; read back the exact lease below.
                pass

        expected_release_fingerprint = self._digest(
            b"useit:idempotency-pre-provider-release:v1",
            claim.lease_token.encode("utf-8"),
        )
        max_attempts = 10
        for attempt in range(max_attempts):
            # Record whether the shielded write had completed before this read.
            pending_write_completed_before_read = pending_write is None or pending_write.done()
            try:
                snapshot = await asyncio.wait_for(reference.get(), timeout=2.0)
            except asyncio.CancelledError:
                raise
            except Exception:
                if attempt + 1 == max_attempts:
                    logging.getLogger(__name__).warning(
                        "Interrupted pre-provider idempotency recovery could not confirm Firestore state (claim_fingerprint=%s)",
                        claim.document_id[:16],
                    )
                    return False
                await asyncio.sleep(min(0.05 * (2 ** attempt), 1.0))
                continue

            if pending_write is not None and not pending_write_completed_before_read and snapshot.exists:
                # A read that already exposes this exact lease and request hash is
                # positive commit evidence even if the client-side acknowledgement
                # is still pending. Do not discard ownership merely because the
                # local RPC task has not completed yet.
                observed = snapshot.to_dict() or {}
                observed_lease = observed.get("lease_token")
                observed_hash = observed.get("request_hash")
                if (
                    observed.get("status") == "processing"
                    and _is_lease_token(observed_lease)
                    and hmac.compare_digest(observed_lease, claim.lease_token)
                    and _is_hmac_digest(observed_hash)
                    and hmac.compare_digest(observed_hash, request_hash)
                ):
                    return await release_claim_before_provider_start(
                        self, claim, attempts=3, timeout_seconds=3.0
                    )

            if pending_write is not None and not pending_write_completed_before_read:
                if not pending_write.done():
                    if attempt + 1 == max_attempts:
                        logging.getLogger(__name__).warning(
                            "Interrupted pre-provider idempotency recovery ended while the replacement write remained pending (claim_fingerprint=%s)",
                            claim.document_id[:16],
                        )
                        return False
                    await asyncio.sleep(min(0.05 * (2 ** attempt), 1.0))
                    continue

                # The replacement completed during the read. Start one new read
                # after completion, including on the final bounded attempt.
                try:
                    snapshot = await asyncio.wait_for(reference.get(), timeout=2.0)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    if attempt + 1 == max_attempts:
                        logging.getLogger(__name__).warning(
                            "Interrupted pre-provider idempotency recovery could not read after the replacement completed (claim_fingerprint=%s)",
                            claim.document_id[:16],
                        )
                        return False
                    await asyncio.sleep(min(0.05 * (2 ** attempt), 1.0))
                    continue

            # A completed-but-unacknowledged write may have raised a deadline
            # while its server-side commit is still pending. Poll only while the
            # exact predecessor version remains visible; never reclaim another owner.
            if (
                predecessor_update_time is not None
                and snapshot.exists
                and snapshot.update_time == predecessor_update_time
            ):
                if attempt + 1 == max_attempts:
                    logging.getLogger(__name__).warning(
                        "Interrupted pre-provider idempotency recovery still sees the predecessor version after bounded polling (claim_fingerprint=%s)",
                        claim.document_id[:16],
                    )
                    return False
                await asyncio.sleep(min(0.05 * (2 ** attempt), 1.0))
                continue

            if not snapshot.exists:
                if attempt + 1 == max_attempts:
                    logging.getLogger(__name__).warning(
                        "Interrupted pre-provider idempotency recovery found no claim after bounded polling (claim_fingerprint=%s)",
                        claim.document_id[:16],
                    )
                    return False
                await asyncio.sleep(min(0.05 * (2 ** attempt), 1.0))
                continue

            existing = snapshot.to_dict() or {}
            lease = existing.get("lease_token")
            stored_hash = existing.get("request_hash")
            owns_claim = (
                existing.get("status") == "processing"
                and _is_lease_token(lease)
                and hmac.compare_digest(lease, claim.lease_token)
                and _is_hmac_digest(stored_hash)
                and hmac.compare_digest(stored_hash, request_hash)
            )
            if owns_claim:
                return await release_claim_before_provider_start(
                    self, claim, attempts=3, timeout_seconds=3.0
                )

            stored_release_fingerprint = existing.get("pre_provider_release_fingerprint")
            return (
                existing.get("status") == "retryable_pre_provider"
                and _has_retryable_release_evidence(existing) and _is_hmac_digest(stored_release_fingerprint)
                and hmac.compare_digest(stored_release_fingerprint, expected_release_fingerprint)
            )

        return False

    async def _await_claim_write(
        self,
        reference,
        claim: IdempotencyClaim,
        request_hash: str,
        operation,
        *,
        predecessor_update_time: datetime | None = None,
    ) -> None:
        write_task = asyncio.create_task(operation)
        try:
            await asyncio.shield(write_task)
        except asyncio.CancelledError:
            self._schedule_interrupted_claim_recovery(
                reference,
                claim,
                request_hash,
                pending_write=write_task,
                predecessor_update_time=predecessor_update_time,
            )
            raise

    async def claim(self, key: str, request_payload: bytes) -> IdempotencyClaimResult:
        key_bytes = self._validate_key(key)
        if not isinstance(request_payload, bytes) or not request_payload:
            raise ValueError("Idempotency request fingerprint must be non-empty bytes.")

        now = self._now()
        document_id = self._digest(b"useit:idempotency-key:v1", key_bytes)
        request_hash = self._digest(b"useit:request-fingerprint:v1", request_payload)
        lease_token = secrets.token_urlsafe(32)
        reference = self._client.collection(self._collection).document(document_id)
        claim_data = {
            "schema_version": 1,
            "request_hash": request_hash,
            "status": "processing",
            "lease_token": lease_token,
            "created_at": now,
            "updated_at": now,
        }
        claim = IdempotencyClaim(document_id=document_id, lease_token=lease_token)

        # Conditional create/update avoids transaction lock contention between
        # independent instances. Only a completed record whose terminal TTL has
        # elapsed can be replaced; processing, uncertain and corrupt states fail closed.
        # The non-TTL replay barrier also survives restores, so check it before
        # reclaiming an expired completion as well as when the primary is absent.
        for attempt in range(5):
            snapshot = await reference.get()
            if not snapshot.exists:
                # The primary record owns legacy-state migration while it exists.
                # Consult the durable barrier only when TTL or historical cleanup
                # has removed that record, and before attempting a new claim.
                barrier_decision = await self.check_replay_barrier(key, request_payload)
                if barrier_decision is not None:
                    return IdempotencyClaimResult(decision=barrier_decision)
                try:
                    await self._await_claim_write(
                        reference,
                        claim,
                        request_hash,
                        reference.create(claim_data, retry=None, timeout=5.0),
                    )
                except AlreadyExists:
                    if attempt == 4:
                        raise
                    await asyncio.sleep(0.01 * 2**attempt)
                    continue
                except Exception as create_error:
                    # Firestore may commit a conditional create while its
                    # acknowledgement is lost. Proceed only when this exact
                    # attempt owns the persisted lease and request fingerprint.
                    try:
                        confirmation = await reference.get()
                    except asyncio.CancelledError:
                        self._schedule_interrupted_claim_recovery(reference, claim, request_hash)
                        raise
                    except Exception as read_error:
                        self._schedule_interrupted_claim_recovery(reference, claim, request_hash)
                        raise create_error from read_error
                    confirmed = confirmation.to_dict() or {} if confirmation.exists else {}
                    confirmed_token = confirmed.get("lease_token")
                    confirmed_hash = confirmed.get("request_hash")
                    owns_claim = (
                        confirmation.exists
                        and confirmed.get("status") == "processing"
                        and _is_lease_token(confirmed_token)
                        and hmac.compare_digest(confirmed_token, lease_token)
                        and _is_hmac_digest(confirmed_hash)
                        and hmac.compare_digest(confirmed_hash, request_hash)
                    )
                    if owns_claim:
                        return IdempotencyClaimResult(
                            decision=IdempotencyDecision.CLAIMED,
                            claim=claim,
                        )
                    if not confirmation.exists:
                        # A negative read can race a late Firestore commit. Poll in
                        # the background and release only this exact pre-provider lease.
                        self._schedule_interrupted_claim_recovery(reference, claim, request_hash)
                        raise create_error
                    if attempt == 4:
                        raise create_error
                    await asyncio.sleep(0.01 * 2**attempt)
                    continue
                return IdempotencyClaimResult(
                    decision=IdempotencyDecision.CLAIMED,
                    claim=claim,
                )

            existing = snapshot.to_dict() or {}
            status = existing.get("status")
            if status == "retryable_pre_provider":
                if not _has_retryable_release_evidence(existing):
                    # Malformed release evidence must stay blocked and must not
                    # retain a TTL that could erase the only reconciliation record.
                    if "expires_at" in existing:
                        try:
                            await reference.update(
                                {"expires_at": DELETE_FIELD},
                                option=self._client.write_option(last_update_time=snapshot.update_time),
                                retry=None,
                            )
                        except NotFound:
                            return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                        except FailedPrecondition:
                            if attempt == 4:
                                raise
                            await asyncio.sleep(0.01 * 2**attempt)
                            continue
                    return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)

                stored_hash = existing["request_hash"]
                if not hmac.compare_digest(stored_hash, request_hash):
                    return IdempotencyClaimResult(decision=IdempotencyDecision.PAYLOAD_MISMATCH)

                # A restored retryable primary may predate a later uncertain provider
                # attempt whose independent, non-TTL replay barrier survived restore.
                # Reconcile the barrier before granting a new lease.
                barrier_decision = await self.check_replay_barrier(key, request_payload)
                if barrier_decision is not None:
                    return IdempotencyClaimResult(decision=barrier_decision)

                try:
                    await self._await_claim_write(
                        reference,
                        claim,
                        request_hash,
                        reference.update(
                            {
                                **claim_data,
                                "expires_at": DELETE_FIELD,
                                "pre_provider_release_fingerprint": DELETE_FIELD,
                                "completion_fingerprint": DELETE_FIELD,
                            },
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                            timeout=5.0,
                        ),
                        predecessor_update_time=snapshot.update_time,
                    )
                except (FailedPrecondition, NotFound):
                    if attempt == 4:
                        raise
                    await asyncio.sleep(0.01 * 2**attempt)
                    continue
                except Exception as update_error:
                    try:
                        confirmation = await reference.get()
                    except asyncio.CancelledError:
                        self._schedule_interrupted_claim_recovery(
                            reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                        )
                        raise
                    except Exception as read_error:
                        self._schedule_interrupted_claim_recovery(
                            reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                        )
                        raise update_error from read_error
                    confirmed = confirmation.to_dict() or {} if confirmation.exists else {}
                    confirmed_token = confirmed.get("lease_token")
                    confirmed_hash = confirmed.get("request_hash")
                    owns_claim = (
                        confirmation.exists
                        and confirmed.get("status") == "processing"
                        and _is_lease_token(confirmed_token)
                        and hmac.compare_digest(confirmed_token, lease_token)
                        and _is_hmac_digest(confirmed_hash)
                        and hmac.compare_digest(confirmed_hash, request_hash)
                    )
                    if owns_claim:
                        return IdempotencyClaimResult(
                            decision=IdempotencyDecision.CLAIMED,
                            claim=claim,
                        )
                    if (
                        confirmation.exists
                        and confirmation.update_time != snapshot.update_time
                        and attempt < 4
                    ):
                        await asyncio.sleep(0.01 * 2**attempt)
                        continue
                    self._schedule_interrupted_claim_recovery(
                        reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                    )
                    raise update_error
                return IdempotencyClaimResult(
                    decision=IdempotencyDecision.CLAIMED,
                    claim=claim,
                )

            # Compare against each known string explicitly: corrupted Firestore
            # values may be lists or maps, which are unhashable and must still
            # reach the fail-closed cleanup path below.
            if status == "processing" or status == "outcome_unknown":
                if "expires_at" in existing:
                    try:
                        await reference.update(
                            {"expires_at": DELETE_FIELD},
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                        )
                    except NotFound:
                        return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                    except FailedPrecondition:
                        if attempt == 4:
                            raise
                        await asyncio.sleep(0.01 * 2**attempt)
                        continue
                stored_hash = existing.get("request_hash")
                if not _is_hmac_digest(stored_hash):
                    return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                decision = (
                    IdempotencyDecision.DUPLICATE
                    if hmac.compare_digest(stored_hash, request_hash)
                    else IdempotencyDecision.PAYLOAD_MISMATCH
                )
                return IdempotencyClaimResult(decision=decision)

            if status != "completed":
                if status != "health_probe" and "expires_at" in existing:
                    try:
                        await reference.update(
                            {"expires_at": DELETE_FIELD},
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                        )
                    except NotFound:
                        return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                    except FailedPrecondition:
                        if attempt == 4:
                            raise
                        await asyncio.sleep(0.01 * 2**attempt)
                        continue
                return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)

            if not _has_valid_completed_expiry_evidence(existing):
                # Corrupt completed records must not be reclaimed or erased by TTL.
                # Preserve the key for reconciliation even when its expiry is stale.
                if "expires_at" in existing:
                    try:
                        await reference.update(
                            {"expires_at": DELETE_FIELD},
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                        )
                    except NotFound:
                        return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                    except FailedPrecondition:
                        if attempt == 4:
                            raise
                        await asyncio.sleep(0.01 * 2**attempt)
                        continue
                return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)

            stored_hash = existing["request_hash"]
            existing_expiry = existing.get("expires_at")
            if not isinstance(existing_expiry, datetime):
                if "expires_at" in existing:
                    try:
                        await reference.update(
                            {"expires_at": DELETE_FIELD},
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                        )
                    except NotFound:
                        return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)
                    except FailedPrecondition:
                        if attempt == 4:
                            raise
                        await asyncio.sleep(0.01 * 2**attempt)
                        continue
                return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)

            if existing_expiry.tzinfo is None:
                existing_expiry = existing_expiry.replace(tzinfo=timezone.utc)
            if existing_expiry.astimezone(timezone.utc) > now:
                if not hmac.compare_digest(stored_hash, request_hash):
                    return IdempotencyClaimResult(decision=IdempotencyDecision.PAYLOAD_MISMATCH)
                return IdempotencyClaimResult(decision=IdempotencyDecision.DUPLICATE)

            # A restore can resurrect an expired completed primary while the
            # independent non-TTL replay barrier still records an uncertain provider
            # outcome. Never replace that primary or dispatch the provider in this case.
            barrier_decision = await self.check_replay_barrier(key, request_payload)
            if barrier_decision is not None:
                return IdempotencyClaimResult(decision=barrier_decision)

            try:
                await self._await_claim_write(
                    reference,
                    claim,
                    request_hash,
                    reference.update(
                        {
                            **claim_data,
                            "expires_at": DELETE_FIELD,
                            "pre_provider_release_fingerprint": DELETE_FIELD,
                            "completion_fingerprint": DELETE_FIELD,
                        },
                        option=self._client.write_option(last_update_time=snapshot.update_time),
                        retry=None,
                        timeout=5.0,
                    ),
                    predecessor_update_time=snapshot.update_time,
                )
            except (FailedPrecondition, NotFound):
                if attempt == 4:
                    raise
                await asyncio.sleep(0.01 * 2**attempt)
                continue
            except Exception as update_error:
                # Replacing an expired completed record is also a claim write.
                # Its acknowledgement can be lost after commit, so confirm the
                # exact lease before returning an error to the API caller.
                try:
                    confirmation = await reference.get()
                except asyncio.CancelledError:
                    self._schedule_interrupted_claim_recovery(
                        reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                    )
                    raise
                except Exception as read_error:
                    self._schedule_interrupted_claim_recovery(
                        reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                    )
                    raise update_error from read_error
                confirmed = confirmation.to_dict() or {} if confirmation.exists else {}
                confirmed_token = confirmed.get("lease_token")
                confirmed_hash = confirmed.get("request_hash")
                owns_claim = (
                    confirmation.exists
                    and confirmed.get("status") == "processing"
                    and _is_lease_token(confirmed_token)
                    and hmac.compare_digest(confirmed_token, lease_token)
                    and _is_hmac_digest(confirmed_hash)
                    and hmac.compare_digest(confirmed_hash, request_hash)
                )
                if owns_claim:
                    return IdempotencyClaimResult(
                        decision=IdempotencyDecision.CLAIMED,
                        claim=claim,
                    )
                if (
                    confirmation.exists
                    and confirmation.update_time != snapshot.update_time
                    and attempt < 4
                ):
                    await asyncio.sleep(0.01 * 2**attempt)
                    continue
                # A predecessor or competing-owner snapshot can race a late commit.
                # Recovery only releases this exact lease and request fingerprint.
                self._schedule_interrupted_claim_recovery(
                        reference, claim, request_hash, predecessor_update_time=snapshot.update_time
                    )
                raise update_error
            return IdempotencyClaimResult(
                decision=IdempotencyDecision.CLAIMED,
                claim=claim,
            )

        raise RuntimeError("Firestore idempotency claim could not be acquired after concurrent updates.")

    async def mark_completed(self, claim: IdempotencyClaim) -> bool:
        return await self._finish(claim, "completed")

    async def mark_outcome_unknown(self, claim: IdempotencyClaim) -> bool:
        """Retain the key when a provider or budget-reservation outcome is uncertain."""
        return await self._finish(claim, "outcome_unknown")

    async def confirm_completed(self, claim: IdempotencyClaim) -> bool:
        """Settle an ambiguous completion without reopening a possibly billed claim."""
        reference = self._client.collection(self._collection).document(claim.document_id)
        expected_fingerprint = self._digest(
            b"useit:idempotency-completed-lease:v1",
            claim.lease_token.encode("utf-8"),
        )

        def is_completed(snapshot) -> bool:
            if not snapshot.exists:
                return False
            existing = snapshot.to_dict() or {}
            stored_fingerprint = existing.get("completion_fingerprint")
            return (
                existing.get("status") == "completed"
                and _is_hmac_digest(stored_fingerprint)
                and hmac.compare_digest(stored_fingerprint, expected_fingerprint)
            )

        loop = asyncio.get_running_loop()
        deadline = loop.time() + COMPLETION_CONFIRM_TIMEOUT_SECONDS
        poll_deadline = min(
            loop.time() + COMPLETION_POLL_TIMEOUT_SECONDS,
            deadline - COMPLETION_FINAL_READ_RESERVE_SECONDS,
        )
        last_error = None
        saw_owned_processing = False
        attempt = 0

        while True:
            remaining = poll_deadline - loop.time()
            if remaining <= 0:
                break
            try:
                snapshot = await asyncio.wait_for(reference.get(), timeout=remaining)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                last_error = exc
            else:
                last_error = None
                if not snapshot.exists:
                    return False
                existing = snapshot.to_dict() or {}
                if existing.get("status") == "completed":
                    return is_completed(snapshot)
                lease = existing.get("lease_token")
                if (
                    existing.get("status") != "processing"
                    or not _is_lease_token(lease)
                    or not hmac.compare_digest(lease, claim.lease_token)
                ):
                    return False
                saw_owned_processing = True

            remaining = poll_deadline - loop.time()
            if remaining <= 0:
                break
            await asyncio.sleep(min(0.05 * (2 ** attempt), 0.2, remaining))
            attempt += 1

        async def read_final_state() -> bool | None:
            read_attempt = 0
            read_error = None
            while True:
                remaining = deadline - loop.time()
                if remaining <= 0:
                    if read_error is not None:
                        raise read_error
                    return None
                try:
                    final_snapshot = await asyncio.wait_for(reference.get(), timeout=remaining)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    read_error = exc
                else:
                    read_error = None
                    if is_completed(final_snapshot):
                        return True
                    if not final_snapshot.exists:
                        return False
                    final_state = final_snapshot.to_dict() or {}
                    final_lease = final_state.get("lease_token")
                    if (
                        final_state.get("status") != "processing"
                        or not _is_lease_token(final_lease)
                        or not hmac.compare_digest(final_lease, claim.lease_token)
                    ):
                        return False

                remaining = deadline - loop.time()
                if remaining <= 0:
                    if read_error is not None:
                        raise read_error
                    return None
                await asyncio.sleep(min(0.05 * (2 ** read_attempt), 0.2, remaining))
                read_attempt += 1

        if not saw_owned_processing:
            if last_error is None:
                return False
            try:
                final_state = await read_final_state()
            except Exception as read_error:
                raise last_error from read_error
            if final_state is True:
                return True
            if final_state is False:
                return False
            raise last_error

        # Reserve one absolute deadline for both the terminal transaction and
        # the final lease-fingerprint read. A timed-out write remains ambiguous;
        # the claim stays blocked rather than being reclaimed by age.
        settlement_deadline = deadline - COMPLETION_FINAL_READ_RESERVE_SECONDS
        try:
            finalized_unknown = await self._finish(
                claim,
                "outcome_unknown",
                deadline=settlement_deadline,
            )
        except asyncio.CancelledError:
            raise
        except Exception as finalize_error:
            try:
                final_state = await read_final_state()
            except Exception as read_error:
                raise finalize_error from read_error
            if final_state is True:
                return True
            if final_state is False:
                return False
            raise finalize_error

        if finalized_unknown:
            return False

        final_state = await read_final_state()
        return final_state is True

    async def release_before_provider_start(self, claim: IdempotencyClaim) -> bool:
        """Persist a lease-bound retryable state with bounded retention only before provider dispatch."""
        reference = self._client.collection(self._collection).document(claim.document_id)
        snapshot = await reference.get()
        if not snapshot.exists:
            return True

        existing = snapshot.to_dict() or {}
        release_fingerprint = self._digest(
            b"useit:idempotency-pre-provider-release:v1",
            claim.lease_token.encode("utf-8"),
        )

        async def confirm_release_after_conflict() -> bool:
            # A duplicate may remove a legacy expiry between our read and the
            # conditional release write. If the exact processing lease and
            # request digest still match, retry against the newly observed
            # document version instead of leaving a confirmed pre-provider
            # denial permanently blocked.
            for attempt in range(3):
                try:
                    confirmation = await reference.get()
                except asyncio.CancelledError:
                    raise
                if not confirmation.exists:
                    return False

                confirmed = confirmation.to_dict() or {}
                confirmed_fingerprint = confirmed.get("pre_provider_release_fingerprint")
                if (
                    confirmed.get("status") == "retryable_pre_provider"
                    and _has_retryable_release_evidence(confirmed)
                    and _is_hmac_digest(confirmed_fingerprint)
                    and hmac.compare_digest(confirmed_fingerprint, release_fingerprint)
                    and isinstance(confirmed.get("expires_at"), datetime)
                ):
                    return True

                if confirmed.get("status") == "retryable_pre_provider":
                    if (
                        not _has_retryable_release_evidence(confirmed)
                        or not _is_hmac_digest(confirmed_fingerprint)
                        or not hmac.compare_digest(confirmed_fingerprint, release_fingerprint)
                    ):
                        return False
                    update = {"expires_at": expires_at, "updated_at": now}
                else:
                    confirmed_lease = confirmed.get("lease_token")
                    if (
                        confirmed.get("status") != "processing"
                        or not _is_lease_token(confirmed_lease)
                        or not hmac.compare_digest(confirmed_lease, claim.lease_token)
                        or not _is_hmac_digest(confirmed.get("request_hash"))
                    ):
                        return False
                    update = {
                        "status": "retryable_pre_provider",
                        "lease_token": DELETE_FIELD,
                        "expires_at": expires_at,
                        "completion_fingerprint": DELETE_FIELD,
                        "pre_provider_release_fingerprint": release_fingerprint,
                        "updated_at": now,
                    }

                try:
                    await reference.update(
                        update,
                        option=self._client.write_option(last_update_time=confirmation.update_time),
                        retry=None,
                    )
                except NotFound:
                    return True
                except FailedPrecondition:
                    if attempt == 2:
                        return False
                    continue
                except Exception as update_error:
                    try:
                        after = await reference.get()
                    except Exception as read_error:
                        raise update_error from read_error
                    after_data = after.to_dict() or {} if after.exists else {}
                    after_fingerprint = after_data.get("pre_provider_release_fingerprint")
                    if (
                        after.exists
                        and after_data.get("status") == "retryable_pre_provider"
                        and _has_retryable_release_evidence(after_data)
                        and _is_hmac_digest(after_fingerprint)
                        and hmac.compare_digest(after_fingerprint, release_fingerprint)
                        and isinstance(after_data.get("expires_at"), datetime)
                    ):
                        return True
                    if attempt == 2:
                        raise update_error
                    continue
                return True
            return False

        now = self._now()
        expires_at = now + timedelta(seconds=self._ttl_seconds)
        if existing.get("status") == "retryable_pre_provider":
            stored_fingerprint = existing.get("pre_provider_release_fingerprint")
            if not _has_retryable_release_evidence(existing):
                if "expires_at" in existing:
                    try:
                        await reference.update(
                            {"expires_at": DELETE_FIELD},
                            option=self._client.write_option(last_update_time=snapshot.update_time),
                            retry=None,
                        )
                    except (NotFound, FailedPrecondition):
                        return False
                return False
            # Valid evidence belongs to another lease: never mutate its TTL.
            if not hmac.compare_digest(stored_fingerprint, release_fingerprint):
                return False
            if isinstance(existing.get("expires_at"), datetime):
                return True
            try:
                await reference.update(
                    {"expires_at": expires_at, "updated_at": now},
                    option=self._client.write_option(last_update_time=snapshot.update_time),
                    retry=None,
                )
            except NotFound:
                return True
            except FailedPrecondition:
                return await confirm_release_after_conflict()
            except Exception as update_error:
                try:
                    confirmation = await reference.get()
                except Exception as read_error:
                    raise update_error from read_error
                confirmed = confirmation.to_dict() or {} if confirmation.exists else {}
                confirmed_fingerprint = confirmed.get("pre_provider_release_fingerprint")
                if (
                    confirmation.exists
                    and confirmed.get("status") == "retryable_pre_provider"
                    and _has_retryable_release_evidence(confirmed)
                    and _is_hmac_digest(confirmed_fingerprint)
                    and hmac.compare_digest(confirmed_fingerprint, release_fingerprint)
                    and isinstance(confirmed.get("expires_at"), datetime)
                ):
                    return True
                if not confirmation.exists:
                    return True
                if confirmation.update_time != snapshot.update_time:
                    return False
                raise update_error
            return True

        lease = existing.get("lease_token")
        if (
            existing.get("status") != "processing"
            or not _is_lease_token(lease)
            or not hmac.compare_digest(lease, claim.lease_token)
        ):
            return False

        if not _is_hmac_digest(existing.get("request_hash")):
            # A malformed request fingerprint must not become TTL-eligible.
            if "expires_at" in existing:
                try:
                    await reference.update(
                        {"expires_at": DELETE_FIELD},
                        option=self._client.write_option(last_update_time=snapshot.update_time),
                        retry=None,
                    )
                except (NotFound, FailedPrecondition):
                    return False
            return False

        try:
            await reference.update(
                {
                    "status": "retryable_pre_provider",
                    "lease_token": DELETE_FIELD,
                    "expires_at": expires_at,
                    "completion_fingerprint": DELETE_FIELD,
                    "pre_provider_release_fingerprint": release_fingerprint,
                    "updated_at": now,
                },
                option=self._client.write_option(last_update_time=snapshot.update_time),
                retry=None,
            )
        except NotFound:
            return True
        except FailedPrecondition:
            return await confirm_release_after_conflict()
        except Exception as update_error:
            try:
                confirmation = await reference.get()
            except Exception as read_error:
                raise update_error from read_error
            confirmed = confirmation.to_dict() or {} if confirmation.exists else {}
            stored_fingerprint = confirmed.get("pre_provider_release_fingerprint")
            if (
                confirmation.exists
                and confirmed.get("status") == "retryable_pre_provider"
                and _has_retryable_release_evidence(confirmed)
                and _is_hmac_digest(stored_fingerprint)
                and hmac.compare_digest(stored_fingerprint, release_fingerprint)
                and isinstance(confirmed.get("expires_at"), datetime)
            ):
                return True
            if not confirmation.exists:
                return True
            if confirmation.update_time != snapshot.update_time:
                return False
            raise update_error
        return True

    async def _finish(
        self,
        claim: IdempotencyClaim,
        status: str,
        *,
        deadline: float | None = None,
    ) -> bool:
        if status not in {"completed", "outcome_unknown"}:
            raise ValueError("Invalid idempotency terminal status.")
        reference = self._client.collection(self._collection).document(claim.document_id)
        barrier_reference = self._client.collection(self._replay_barrier_collection).document(claim.document_id)
        barrier_lease_fingerprint = self._digest(
            b"useit:idempotency-outcome-unknown-lease:v1",
            claim.lease_token.encode("utf-8"),
        )

        @async_transactional
        async def finish_in_transaction(transaction):
            snapshot = await reference.get(transaction=transaction)
            if not snapshot.exists:
                return False
            existing = snapshot.to_dict() or {}
            lease = existing.get("lease_token")
            if (
                existing.get("status") != "processing"
                or not _is_lease_token(lease)
                or not hmac.compare_digest(lease, claim.lease_token)
            ):
                return False
            completed_at = self._now()
            if status == "outcome_unknown":
                barrier_snapshot = await barrier_reference.get(transaction=transaction)
                if barrier_snapshot.exists:
                    barrier = barrier_snapshot.to_dict() or {}
                    stored_lease_fingerprint = barrier.get("lease_fingerprint")
                    if (
                        not _is_hmac_digest(stored_lease_fingerprint)
                        or not hmac.compare_digest(stored_lease_fingerprint, barrier_lease_fingerprint)
                    ):
                        return False
                else:
                    barrier_data = {
                        "schema_version": 1,
                        "reason": "outcome_unknown",
                        "lease_fingerprint": barrier_lease_fingerprint,
                        "created_at": completed_at,
                    }
                    request_hash = existing.get("request_hash")
                    if _is_hmac_digest(request_hash):
                        barrier_data["request_hash"] = request_hash
                    transaction.create(barrier_reference, barrier_data)

            updates = {
                "status": status,
                "lease_token": None,
                "updated_at": completed_at,
            }
            if status == "completed":
                updates["completion_fingerprint"] = self._digest(
                    b"useit:idempotency-completed-lease:v1",
                    claim.lease_token.encode("utf-8"),
                )
                if _has_valid_completed_expiry_evidence(existing):
                    updates["expires_at"] = completed_at + timedelta(seconds=self._ttl_seconds)
                else:
                    # A corrupt request digest cannot authorize TTL deletion.
                    # Keep the completed key blocked until evidence-backed repair.
                    updates["expires_at"] = DELETE_FIELD
                    logging.getLogger(__name__).warning(
                        "Completed idempotency claim retained without TTL because request evidence is invalid (claim_fingerprint=%s)",
                        claim.document_id[:16],
                    )
            else:
                # Provider outcome is uncertain: retain the key until explicit
                # evidence-backed reconciliation, never TTL-based replay.
                updates["expires_at"] = DELETE_FIELD
                updates["completion_fingerprint"] = DELETE_FIELD
            updates["pre_provider_release_fingerprint"] = DELETE_FIELD
            transaction.update(reference, updates)
            return True

        loop = asyncio.get_running_loop()
        if deadline is None:
            deadline = loop.time() + COMPLETION_SETTLEMENT_TIMEOUT_SECONDS
        remaining = deadline - loop.time()
        if remaining <= 0:
            raise TimeoutError("Firestore idempotency settlement deadline elapsed.")
        transaction = self._client.transaction(max_attempts=5)
        settlement_task = asyncio.create_task(finish_in_transaction(transaction))
        return await _await_shielded_task(
            settlement_task,
            timeout_seconds=remaining,
            operation=f"{status} idempotency settlement",
        )


    async def check_connection(self) -> bool:
        """Verify transaction read/create/update/delete capability without touching claims.

        The first readiness probe performs a bounded write lifecycle against a
        random, per-instance health document. The document contains no user data
        and is deleted before readiness succeeds. Later probes perform a cheap
        read-only connectivity check after the write capability has been proven.
        """
        reference = self._client.collection(self._collection).document(self._health_probe_document_id)
        async with self._health_probe_lock:
            if self._write_capability_verified:
                snapshot = await asyncio.wait_for(reference.get(), timeout=5.0)
                if snapshot.exists:
                    raise RuntimeError("Firestore readiness probe document was not cleaned up.")
                return True

            probe_token = secrets.token_urlsafe(32)
            now = self._now()
            expires_at = now + timedelta(minutes=5)

            async def run_probe_transaction(operation):
                return await asyncio.wait_for(
                    operation(self._client.transaction(max_attempts=5)),
                    timeout=5.0,
                )

            @async_transactional
            async def remove_stale_probe(transaction):
                snapshot = await reference.get(transaction=transaction)
                if snapshot.exists:
                    transaction.delete(reference)

            # Recover a bounded probe left behind by an interrupted startup.
            # If delete permission is absent, readiness remains failed closed.
            await run_probe_transaction(remove_stale_probe)

            @async_transactional
            async def create_probe(transaction):
                snapshot = await reference.get(transaction=transaction)
                if snapshot.exists:
                    raise RuntimeError("Firestore readiness probe document already exists.")
                transaction.set(
                    reference,
                    {
                        "schema_version": 1,
                        "status": "health_probe",
                        "probe_token": probe_token,
                        "created_at": now,
                        "updated_at": now,
                        "expires_at": expires_at,
                    },
                )

            @async_transactional
            async def update_probe(transaction):
                snapshot = await reference.get(transaction=transaction)
                existing = snapshot.to_dict() or {}
                stored_token = existing.get("probe_token")
                if not snapshot.exists or not _is_lease_token(stored_token) or not hmac.compare_digest(stored_token, probe_token):
                    raise RuntimeError("Firestore readiness probe could not verify its write.")
                transaction.update(reference, {"updated_at": self._now()})

            @async_transactional
            async def delete_probe(transaction):
                snapshot = await reference.get(transaction=transaction)
                if not snapshot.exists:
                    return
                existing = snapshot.to_dict() or {}
                stored_token = existing.get("probe_token")
                if not _is_lease_token(stored_token) or not hmac.compare_digest(stored_token, probe_token):
                    raise RuntimeError("Firestore readiness probe ownership changed before cleanup.")
                transaction.delete(reference)

            # Always attempt cleanup after the create attempt, including when a
            # transaction times out or the update capability check is denied.
            # A probe that was never committed is a no-op; unexpected ownership
            # changes fail closed rather than deleting another record.
            try:
                await run_probe_transaction(create_probe)
                await run_probe_transaction(update_probe)
            finally:
                await run_probe_transaction(delete_probe)

            self._write_capability_verified = True
            return True
