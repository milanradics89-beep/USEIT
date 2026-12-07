from __future__ import annotations

import argparse
import asyncio
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Any

from backend.idempotency_store import (
    DEFAULT_IDEMPOTENCY_TTL_SECONDS,
    MAX_IDEMPOTENCY_TTL_SECONDS,
    MIN_IDEMPOTENCY_TTL_SECONDS,
    _has_retryable_release_evidence,
    _has_valid_completed_expiry_evidence,
)
from google.cloud.firestore_v1 import DELETE_FIELD
from google.cloud.firestore_v1.async_client import AsyncClient
from google.cloud.firestore_v1.async_transaction import async_transactional

DEFAULT_COLLECTION = "analysis_idempotency_v1"
TTL_ALLOWED_STATUSES = ("health_probe",)
_PROJECT_ID_RE = re.compile(r"^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
async def _remove_legacy_expiry_transactionally(client: AsyncClient, reference: Any) -> bool:
    @async_transactional
    async def remove(transaction):
        snapshot = await reference.get(transaction=transaction)
        if not snapshot.exists:
            return False
        data = snapshot.to_dict() or {}
        status = data.get("status")
        if status in TTL_ALLOWED_STATUSES or "expires_at" not in data:
            return False
        if status == "completed" and _has_valid_completed_expiry_evidence(data):
            return False
        if status == "retryable_pre_provider" and _has_retryable_release_evidence(data):
            return False
        transaction.update(reference, {"expires_at": DELETE_FIELD})
        return True

    return await remove(client.transaction(max_attempts=5))


def _retryable_expiry_deadline(data: dict[str, Any], *, now: datetime, ttl_seconds: int) -> datetime:
    updated_at = data.get("updated_at")
    if isinstance(updated_at, datetime):
        if updated_at.tzinfo is None:
            updated_at = updated_at.replace(tzinfo=timezone.utc)
        retention_start = min(updated_at.astimezone(timezone.utc), now)
    else:
        retention_start = now
    return retention_start + timedelta(seconds=ttl_seconds)


def _needs_retryable_expiry_repair(
    data: dict[str, Any],
    *,
    now: datetime,
    ttl_seconds: int,
) -> bool:
    existing_expiry = data.get("expires_at")
    if not isinstance(existing_expiry, datetime):
        return True
    if existing_expiry.tzinfo is None:
        existing_expiry = existing_expiry.replace(tzinfo=timezone.utc)
    deadline = _retryable_expiry_deadline(data, now=now, ttl_seconds=ttl_seconds)
    return existing_expiry.astimezone(timezone.utc) > deadline


async def _ensure_retryable_expiry_transactionally(
    client: AsyncClient,
    reference: Any,
    *,
    now: datetime,
    ttl_seconds: int,
) -> bool:
    @async_transactional
    async def ensure(transaction):
        snapshot = await reference.get(transaction=transaction)
        if not snapshot.exists:
            return False
        data = snapshot.to_dict() or {}
        if data.get("status") != "retryable_pre_provider":
            return False
        if not _has_retryable_release_evidence(data):
            return False
        if not _needs_retryable_expiry_repair(data, now=now, ttl_seconds=ttl_seconds):
            return False
        transaction.update(
            reference,
            {"expires_at": _retryable_expiry_deadline(data, now=now, ttl_seconds=ttl_seconds)},
        )
        return True

    return await ensure(client.transaction(max_attempts=5))


async def migrate_legacy_expiry_fields(
    client: AsyncClient,
    *,
    collection_name: str = DEFAULT_COLLECTION,
    apply: bool = False,
    page_size: int = 200,
    ttl_seconds: int = DEFAULT_IDEMPOTENCY_TTL_SECONDS,
) -> dict[str, int]:
    """Remove unsafe expiry fields and bound confirmed pre-provider retryable records.

    The caller must disable the collection TTL policy and drain old writers before
    applying this migration. Every write rechecks the document status transactionally.
    Processing, outcome-unknown and unknown/corrupt states never receive an expiry.
    """
    if not isinstance(page_size, int) or isinstance(page_size, bool) or page_size < 1:
        raise ValueError("page_size must be a positive integer")
    if (
        not isinstance(ttl_seconds, int)
        or isinstance(ttl_seconds, bool)
        or not MIN_IDEMPOTENCY_TTL_SECONDS <= ttl_seconds <= MAX_IDEMPOTENCY_TTL_SECONDS
    ):
        raise ValueError("ttl_seconds must be between 60 and 3600 seconds")

    # Fetch each bounded page completely before doing sequential transactions.
    # AsyncQuery.stream() has a finite RPC deadline; holding its iterator open
    # while awaiting one transaction per document can discard unread snapshots.
    # An explicit document-name order and cursor make each next page deterministic.
    collection = client.collection(collection_name)
    base_query = collection.select([
        "status", "expires_at", "updated_at", "request_hash", "completion_fingerprint", "pre_provider_release_fingerprint"
    ]).order_by("__name__")
    cursor = None
    scanned = 0
    candidates = 0
    migrated = 0
    retryable_retention_candidates = 0
    retryable_retention_set = 0
    migration_now = datetime.now(timezone.utc)

    while True:
        page_query = base_query.limit(page_size)
        if cursor is not None:
            page_query = page_query.start_after(cursor)
        page = await page_query.get()
        if not page:
            break

        for snapshot in page:
            scanned += 1
            data = snapshot.to_dict() or {}
            status = data.get("status")
            if status == "retryable_pre_provider":
                if not _has_retryable_release_evidence(data):
                    # Malformed retryable claims must remain blocked. Remove an
                    # existing TTL so Firestore cannot erase evidence needed for
                    # operator reconciliation or accidentally reopen the key.
                    if "expires_at" in data:
                        candidates += 1
                        if apply and await _remove_legacy_expiry_transactionally(client, snapshot.reference):
                            migrated += 1
                    continue
                if _needs_retryable_expiry_repair(data, now=migration_now, ttl_seconds=ttl_seconds):
                    retryable_retention_candidates += 1
                    if apply and await _ensure_retryable_expiry_transactionally(
                        client,
                        snapshot.reference,
                        now=migration_now,
                        ttl_seconds=ttl_seconds,
                    ):
                        retryable_retention_set += 1
                continue
            if status in TTL_ALLOWED_STATUSES or "expires_at" not in data:
                continue
            if status == "completed" and _has_valid_completed_expiry_evidence(data):
                continue
            candidates += 1
            if apply and await _remove_legacy_expiry_transactionally(client, snapshot.reference):
                migrated += 1

        cursor = page[-1]
        if len(page) < page_size:
            break

    return {
        "scanned": scanned,
        "candidates": candidates,
        "migrated": migrated,
        "retryable_retention_candidates": retryable_retention_candidates,
        "retryable_retention_set": retryable_retention_set,
    }


async def _run(project_id: str, *, apply: bool, ttl_seconds: int) -> dict[str, int]:
    client = AsyncClient(project=project_id)
    try:
        return await migrate_legacy_expiry_fields(client, apply=apply, ttl_seconds=ttl_seconds)
    finally:
        client.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Dry-run or safely migrate legacy USEIT idempotency TTL fields."
    )
    parser.add_argument("--apply", action="store_true", help="Remove unsafe expires_at fields and bound retryable pre-provider retention.")
    parser.add_argument("--ttl-disabled-confirmed", action="store_true", help="Confirm the analysis_idempotency_v1 TTL policy is disabled.")
    parser.add_argument("--old-writers-drained", action="store_true", help="Confirm all old application writers are drained.")
    args = parser.parse_args(argv)

    if "FIRESTORE_EMULATOR_HOST" in os.environ:
        parser.error(
            "FIRESTORE_EMULATOR_HOST must be unset for the operator migration CLI; "
            "run emulator tests through the injected-client migration function instead."
        )

    project_id = os.environ.get("USEIT_FIRESTORE_PROJECT_ID", "").strip()
    if not _PROJECT_ID_RE.fullmatch(project_id):
        parser.error("USEIT_FIRESTORE_PROJECT_ID must be the verified 6-30 character Google Cloud project ID.")
    if args.apply and not args.ttl_disabled_confirmed:
        parser.error("--apply requires --ttl-disabled-confirmed.")
    if args.apply and not args.old_writers_drained:
        parser.error("--apply requires --old-writers-drained.")
    try:
        ttl_seconds = int(os.environ.get("USEIT_IDEMPOTENCY_TTL_SECONDS", str(DEFAULT_IDEMPOTENCY_TTL_SECONDS)))
    except ValueError:
        parser.error("USEIT_IDEMPOTENCY_TTL_SECONDS must be an integer.")
    if not MIN_IDEMPOTENCY_TTL_SECONDS <= ttl_seconds <= MAX_IDEMPOTENCY_TTL_SECONDS:
        parser.error("USEIT_IDEMPOTENCY_TTL_SECONDS must be between 60 and 3600 seconds.")

    summary = asyncio.run(_run(project_id, apply=args.apply, ttl_seconds=ttl_seconds))
    mode = "apply" if args.apply else "dry-run"
    print(
        f"mode={mode} scanned={summary['scanned']} "
        f"remove_candidates={summary['candidates']} removed={summary['migrated']} "
        f"retryable_retention_candidates={summary['retryable_retention_candidates']} "
        f"retryable_retention_set={summary['retryable_retention_set']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
