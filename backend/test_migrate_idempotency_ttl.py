from __future__ import annotations

import os
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from google.auth.credentials import AnonymousCredentials
from google.cloud.firestore_v1.async_client import AsyncClient

from backend import migrate_idempotency_ttl
from backend.idempotency_store import DEFAULT_IDEMPOTENCY_TTL_SECONDS
from backend.migrate_idempotency_ttl import migrate_legacy_expiry_fields


@pytest.mark.asyncio
async def test_ttl_migration_dry_run_and_apply_only_remove_nonterminal_expiry_fields():
    if not os.environ.get("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = os.environ.get("GOOGLE_CLOUD_PROJECT", "useit-test")
    collection_name = f"test_idempotency_ttl_{uuid.uuid4().hex[:16]}"
    client = AsyncClient(project=project, credentials=AnonymousCredentials())
    now = datetime(2026, 11, 27, 6, 0, tzinfo=timezone.utc)
    collection = client.collection(collection_name)
    processing = collection.document("processing")
    unknown = collection.document("unknown")
    corrupt = collection.document("corrupt")
    completed = collection.document("completed")
    completed_corrupt = collection.document("completed-corrupt")
    completed_bad_fingerprint = collection.document("completed-bad-fingerprint")
    health_probe = collection.document("health-probe")
    retryable = collection.document("retryable-pre-provider")
    retryable_corrupt_expiry = collection.document("retryable-corrupt-expiry")
    retryable_corrupt_no_expiry = collection.document("retryable-corrupt-no-expiry")
    retryable_updated_at = now - timedelta(seconds=1_200)
    try:
        await processing.set({"status": "processing", "expires_at": now})
        await unknown.set({"status": "outcome_unknown", "expires_at": now})
        await corrupt.set({"status": "corrupt_state", "expires_at": now})
        # A valid legacy completion may expire even without completion_fingerprint.
        await completed.set({
            "status": "completed",
            "request_hash": "a" * 64,
            "expires_at": now,
        })
        await completed_corrupt.set({
            "status": "completed",
            "request_hash": "é",
            "expires_at": now,
        })
        await completed_bad_fingerprint.set({
            "status": "completed",
            "request_hash": "b" * 64,
            "completion_fingerprint": "é",
            "expires_at": now,
        })
        await health_probe.set({"status": "health_probe", "expires_at": now})
        await retryable.set({
            "status": "retryable_pre_provider",
            "request_hash": "a" * 64,
            "pre_provider_release_fingerprint": "b" * 64,
            "updated_at": retryable_updated_at,
        })
        await retryable_corrupt_expiry.set({
            "status": "retryable_pre_provider",
            "request_hash": "é",
            "pre_provider_release_fingerprint": "c" * 64,
            "expires_at": now,
        })
        await retryable_corrupt_no_expiry.set({
            "status": "retryable_pre_provider",
            "request_hash": "d" * 64,
            "updated_at": now,
        })

        dry_run = await migrate_legacy_expiry_fields(client, collection_name=collection_name, page_size=2)
        assert dry_run == {
            "scanned": 10,
            "candidates": 6,
            "migrated": 0,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 0,
        }
        assert "expires_at" in ((await processing.get()).to_dict() or {})
        assert "expires_at" in ((await unknown.get()).to_dict() or {})
        assert "expires_at" in ((await corrupt.get()).to_dict() or {})
        assert "expires_at" in ((await completed.get()).to_dict() or {})
        assert "expires_at" in ((await completed_corrupt.get()).to_dict() or {})
        assert "expires_at" in ((await completed_bad_fingerprint.get()).to_dict() or {})
        assert "expires_at" in ((await health_probe.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable.get()).to_dict() or {})
        assert "expires_at" in ((await retryable_corrupt_expiry.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable_corrupt_no_expiry.get()).to_dict() or {})

        applied = await migrate_legacy_expiry_fields(client, collection_name=collection_name, apply=True, page_size=2)
        assert applied == {
            "scanned": 10,
            "candidates": 6,
            "migrated": 6,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 1,
        }
        assert "expires_at" not in ((await processing.get()).to_dict() or {})
        assert "expires_at" not in ((await unknown.get()).to_dict() or {})
        assert "expires_at" not in ((await corrupt.get()).to_dict() or {})
        assert "expires_at" not in ((await completed_corrupt.get()).to_dict() or {})
        assert "expires_at" not in ((await completed_bad_fingerprint.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable_corrupt_expiry.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable_corrupt_no_expiry.get()).to_dict() or {})
        assert "expires_at" in ((await completed.get()).to_dict() or {})
        assert "expires_at" in ((await health_probe.get()).to_dict() or {})
        retryable_data = (await retryable.get()).to_dict() or {}
        assert retryable_data["expires_at"] == retryable_updated_at + timedelta(seconds=DEFAULT_IDEMPOTENCY_TTL_SECONDS)

        verification = await migrate_legacy_expiry_fields(client, collection_name=collection_name, page_size=2)
        assert verification == {
            "scanned": 10,
            "candidates": 0,
            "migrated": 0,
            "retryable_retention_candidates": 0,
            "retryable_retention_set": 0,
        }
    finally:
        await client.recursive_delete(client.collection(collection_name))
        client.close()


@pytest.mark.asyncio
async def test_ttl_migration_rejects_invalid_page_sizes():
    client = AsyncClient(project="useit-test", credentials=AnonymousCredentials())
    try:
        with pytest.raises(ValueError, match="page_size must be a positive integer"):
            await migrate_legacy_expiry_fields(client, page_size=0)
        with pytest.raises(ValueError, match="page_size must be a positive integer"):
            await migrate_legacy_expiry_fields(client, page_size=True)
    finally:
        client.close()


@pytest.mark.parametrize("emulator_host", ["", " ", "127.0.0.1:8080"])
@pytest.mark.parametrize(
    "args",
    [
        [],
        ["--apply", "--ttl-disabled-confirmed", "--old-writers-drained"],
    ],
)
def test_ttl_migration_operator_cli_rejects_emulator_routing(monkeypatch, capsys, args, emulator_host):
    monkeypatch.setenv("USEIT_FIRESTORE_PROJECT_ID", "useit-test")
    monkeypatch.setenv("FIRESTORE_EMULATOR_HOST", emulator_host)

    def unexpected_cloud_run(*_args, **_kwargs):
        pytest.fail("operator migration must not construct a Firestore client when emulator routing is set")

    monkeypatch.setattr(migrate_idempotency_ttl, "_run", unexpected_cloud_run)
    with pytest.raises(SystemExit) as error:
        migrate_idempotency_ttl.main(args)

    assert error.value.code == 2
    assert "FIRESTORE_EMULATOR_HOST must be unset" in capsys.readouterr().err



@pytest.mark.asyncio
async def test_ttl_migration_caps_far_future_retryable_expiry_and_preserves_earlier_expiry():
    if not os.environ.get("FIRESTORE_EMULATOR_HOST"):
        pytest.skip("requires local Firestore emulator")
    project = "ttl-bound-" + uuid.uuid4().hex[:12]
    collection_name = f"test_idempotency_ttl_bound_{uuid.uuid4().hex[:12]}"
    client = AsyncClient(project=project, credentials=AnonymousCredentials())
    now = datetime.now(timezone.utc)
    collection = client.collection(collection_name)
    far_future = collection.document("far-future")
    valid_earlier = collection.document("valid-earlier")
    release_evidence = {
        "status": "retryable_pre_provider",
        "request_hash": "a" * 64,
        "pre_provider_release_fingerprint": "b" * 64,
        "updated_at": now,
    }
    try:
        await far_future.set({
            **release_evidence,
            "expires_at": datetime(2099, 1, 1, tzinfo=timezone.utc),
        })
        earlier_expiry = now + timedelta(seconds=60)
        await valid_earlier.set({
            **release_evidence,
            "expires_at": earlier_expiry,
        })

        dry_run = await migrate_legacy_expiry_fields(client, collection_name=collection_name)
        assert dry_run == {
            "scanned": 2,
            "candidates": 0,
            "migrated": 0,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 0,
        }
        assert (await far_future.get()).get("expires_at") == datetime(2099, 1, 1, tzinfo=timezone.utc)
        assert (await valid_earlier.get()).get("expires_at") == earlier_expiry

        applied = await migrate_legacy_expiry_fields(client, collection_name=collection_name, apply=True)
        assert applied == {
            "scanned": 2,
            "candidates": 0,
            "migrated": 0,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 1,
        }
        capped_expiry = (await far_future.get()).get("expires_at")
        assert capped_expiry < datetime(2099, 1, 1, tzinfo=timezone.utc)
        assert capped_expiry <= now + timedelta(seconds=DEFAULT_IDEMPOTENCY_TTL_SECONDS)
        assert (await valid_earlier.get()).get("expires_at") == earlier_expiry

        verification = await migrate_legacy_expiry_fields(client, collection_name=collection_name)
        assert verification["retryable_retention_candidates"] == 0
    finally:
        await client.recursive_delete(client.collection(collection_name))
        client.close()
