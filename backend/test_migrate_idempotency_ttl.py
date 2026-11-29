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
async def test_ttl_migration_dry_run_and_apply_only_retain_complete_retryable_evidence():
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
    health_probe = collection.document("health-probe")
    retryable = collection.document("retryable-pre-provider")
    retryable_missing_hash = collection.document("retryable-missing-hash")
    retryable_missing_release = collection.document("retryable-missing-release")
    retryable_missing_evidence = collection.document("retryable-missing-evidence")
    retryable_updated_at = now - timedelta(seconds=1_200)
    try:
        await processing.set({"status": "processing", "expires_at": now})
        await unknown.set({"status": "outcome_unknown", "expires_at": now})
        await corrupt.set({"status": "corrupt_state", "expires_at": now})
        await completed.set({"status": "completed", "expires_at": now})
        await health_probe.set({"status": "health_probe", "expires_at": now})
        await retryable.set(
            {
                "status": "retryable_pre_provider",
                "request_hash": "a" * 64,
                "pre_provider_release_fingerprint": "b" * 64,
                "updated_at": retryable_updated_at,
            }
        )
        await retryable_missing_hash.set(
            {
                "status": "retryable_pre_provider",
                "pre_provider_release_fingerprint": "c" * 64,
                "expires_at": now,
            }
        )
        await retryable_missing_release.set(
            {
                "status": "retryable_pre_provider",
                "request_hash": "d" * 64,
                "expires_at": now,
            }
        )
        await retryable_missing_evidence.set(
            {
                "status": "retryable_pre_provider",
                "request_hash": "e" * 64,
                "updated_at": retryable_updated_at,
            }
        )

        dry_run = await migrate_legacy_expiry_fields(client, collection_name=collection_name, page_size=2)
        assert dry_run == {
            "scanned": 9,
            "candidates": 5,
            "migrated": 0,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 0,
        }
        for reference in (processing, unknown, corrupt, retryable_missing_hash, retryable_missing_release):
            assert "expires_at" in ((await reference.get()).to_dict() or {})
        assert "expires_at" in ((await completed.get()).to_dict() or {})
        assert "expires_at" in ((await health_probe.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable.get()).to_dict() or {})
        assert "expires_at" not in ((await retryable_missing_evidence.get()).to_dict() or {})

        applied = await migrate_legacy_expiry_fields(client, collection_name=collection_name, apply=True, page_size=2)
        assert applied == {
            "scanned": 9,
            "candidates": 5,
            "migrated": 5,
            "retryable_retention_candidates": 1,
            "retryable_retention_set": 1,
        }
        for reference in (processing, unknown, corrupt, retryable_missing_hash, retryable_missing_release):
            assert "expires_at" not in ((await reference.get()).to_dict() or {})
        assert "expires_at" in ((await completed.get()).to_dict() or {})
        assert "expires_at" in ((await health_probe.get()).to_dict() or {})
        retryable_data = (await retryable.get()).to_dict() or {}
        assert retryable_data["expires_at"] == retryable_updated_at + timedelta(seconds=DEFAULT_IDEMPOTENCY_TTL_SECONDS)
        assert "expires_at" not in ((await retryable_missing_evidence.get()).to_dict() or {})

        verification = await migrate_legacy_expiry_fields(client, collection_name=collection_name, page_size=2)
        assert verification == {
            "scanned": 9,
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


@pytest.mark.parametrize("emulator_value", ["127.0.0.1:8080", "", "   "])
@pytest.mark.parametrize(
    "args",
    [
        [],
        ["--apply", "--ttl-disabled-confirmed", "--old-writers-drained"],
    ],
)
def test_ttl_migration_operator_cli_rejects_emulator_routing(monkeypatch, capsys, args, emulator_value):
    monkeypatch.setenv("USEIT_FIRESTORE_PROJECT_ID", "useit-test")
    monkeypatch.setenv("FIRESTORE_EMULATOR_HOST", emulator_value)

    def unexpected_cloud_run(*_args, **_kwargs):
        pytest.fail("operator migration must not construct a Firestore client when emulator routing is set")

    monkeypatch.setattr(migrate_idempotency_ttl, "_run", unexpected_cloud_run)
    with pytest.raises(SystemExit) as error:
        migrate_idempotency_ttl.main(args)

    assert error.value.code == 2
    assert "FIRESTORE_EMULATOR_HOST must be unset" in capsys.readouterr().err


def test_ttl_migration_operator_cli_allows_unset_emulator_routing(monkeypatch):
    monkeypatch.delenv("FIRESTORE_EMULATOR_HOST", raising=False)
    monkeypatch.setenv("USEIT_FIRESTORE_PROJECT_ID", "useit-test")

    async def fake_run(project_id, *, apply, ttl_seconds):
        assert project_id == "useit-test"
        assert apply is False
        assert ttl_seconds == DEFAULT_IDEMPOTENCY_TTL_SECONDS
        return {
            "scanned": 0,
            "candidates": 0,
            "migrated": 0,
            "retryable_retention_candidates": 0,
            "retryable_retention_set": 0,
        }

    monkeypatch.setattr(migrate_idempotency_ttl, "_run", fake_run)
    assert migrate_idempotency_ttl.main([]) == 0

