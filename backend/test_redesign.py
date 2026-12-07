import asyncio
import base64
import zlib
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest

from fastapi import HTTPException
from fastapi.testclient import TestClient

from backend.main import app
from backend.idempotency_store import IdempotencyClaim, IdempotencyClaimResult, IdempotencyDecision
from backend.redesign import RedesignRequest, _client, _image_file, _is_complete_png, redesign
from backend import redesign as redesign_module

client = TestClient(app)
PNG_BYTES = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC")


def image_uri(payload: bytes = PNG_BYTES) -> str:
    return "data:image/png;base64," + base64.b64encode(payload).decode()


def _png_chunk(chunk_type: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
    return len(data).to_bytes(4, "big") + chunk_type + data + crc.to_bytes(4, "big")


def _rgba_png(*, include_transparency_key: bool = False) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 6, 0, 0, 0))
    chunks = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", header)]
    if include_transparency_key:
        chunks.append(_png_chunk(b"tRNS", b"\x00" * 6))
    chunks.extend((
        _png_chunk(b"IDAT", zlib.compress(bytes((0, 255, 0, 0, 255)))),
        _png_chunk(b"IEND", b""),
    ))
    return b"".join(chunks)


def _png_with_gamma(gamma: bytes, *, duplicate: bool = False, after_idat: bool = False) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 6, 0, 0, 0))
    chunks = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", header)]
    if not after_idat:
        chunks.append(_png_chunk(b"gAMA", gamma))
        if duplicate:
            chunks.append(_png_chunk(b"gAMA", gamma))
    chunks.append(_png_chunk(b"IDAT", zlib.compress(bytes((0, 255, 0, 0, 255)))))
    if after_idat:
        chunks.append(_png_chunk(b"gAMA", gamma))
    chunks.append(_png_chunk(b"IEND", b""))
    return b"".join(chunks)


def test_complete_png_validator_rejects_malformed_gamma_chunks():
    valid_gamma = (45455).to_bytes(4, "big")
    assert _is_complete_png(_png_with_gamma(valid_gamma))
    assert not _is_complete_png(_png_with_gamma(b""))
    assert not _is_complete_png(_png_with_gamma(b"\x00" * 3))
    assert not _is_complete_png(_png_with_gamma(b"\x00" * 5))
    assert not _is_complete_png(_png_with_gamma(b"\x00" * 4))
    assert not _is_complete_png(_png_with_gamma(valid_gamma, duplicate=True))
    assert not _is_complete_png(_png_with_gamma(valid_gamma, after_idat=True))


def _truecolor_png_with_trns(*, palette_before_trns: bool) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 2, 0, 0, 0))
    palette = _png_chunk(b"PLTE", b"\x00\x00\x00")
    transparency = _png_chunk(b"tRNS", b"\x00" * 6)
    chunks = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", header)]
    chunks.extend((palette, transparency) if palette_before_trns else (transparency, palette))
    chunks.extend((
        _png_chunk(b"IDAT", zlib.compress(bytes((0, 255, 0, 0)))),
        _png_chunk(b"IEND", b""),
    ))
    return b"".join(chunks)


def _indexed_png(pixel_index: int, bit_depth: int) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((bit_depth, 3, 0, 0, 0))
    packed_pixel = pixel_index << (8 - bit_depth)
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"PLTE", b"\x00\x00\x00")
        + _png_chunk(b"IDAT", zlib.compress(bytes((0, packed_pixel))))
        + _png_chunk(b"IEND", b"")
    )


@pytest.mark.parametrize("bit_depth", [1, 2, 4, 8])
def test_complete_png_validator_checks_indexed_palette_bounds(bit_depth):
    assert _is_complete_png(_indexed_png(0, bit_depth))
    assert not _is_complete_png(_indexed_png(1, bit_depth))


def _indexed_png_sub_filtered(pixel_indexes: tuple[int, int]) -> bytes:
    header = (2).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 3, 0, 0, 0))
    palette = b"\x00\x00\x00\xff\xff\xff"
    first, second = pixel_indexes
    # PNG Sub filtering stores the second byte as a delta from the reconstructed left byte.
    filtered_row = bytes((1, first, (second - first) & 0xFF))
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"PLTE", palette)
        + _png_chunk(b"IDAT", zlib.compress(filtered_row))
        + _png_chunk(b"IEND", b"")
    )


def test_complete_png_validator_unfilters_sub_filtered_indexed_scanlines():
    # Encoded bytes are [1, 255], which is invalid as a raw palette row.
    # After Sub reconstruction the pixels are [1, 0], both valid palette indexes.
    assert _is_complete_png(_indexed_png_sub_filtered((1, 0)))


def test_complete_png_validator_checks_palette_bounds_after_sub_unfiltering():
    # The encoded bytes [1, 1] reconstruct to [1, 2]; index 2 is outside a two-entry palette.
    assert not _is_complete_png(_indexed_png_sub_filtered((1, 2)))


def test_complete_png_validator_rejects_transparency_key_for_rgba():
    assert _is_complete_png(_rgba_png())
    assert not _is_complete_png(_rgba_png(include_transparency_key=True))


def test_complete_png_validator_requires_truecolor_trns_after_palette():
    assert _is_complete_png(_truecolor_png_with_trns(palette_before_trns=True))
    assert not _is_complete_png(_truecolor_png_with_trns(palette_before_trns=False))


def test_complete_png_validator_rejects_truncated_and_corrupt_png():
    assert _is_complete_png(PNG_BYTES)
    assert not _is_complete_png(PNG_BYTES[:33])

    corrupt_crc = bytearray(PNG_BYTES)
    corrupt_crc[-1] ^= 1
    assert not _is_complete_png(bytes(corrupt_crc))


def test_redesign_uses_application_scoped_async_openai_client():
    shared_client = object()
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(openai_client=shared_client)))

    assert _client(request) is shared_client


def test_redesign_rejects_missing_application_openai_client():
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(openai_client=None)))

    try:
        _client(request)
    except HTTPException as exc:
        assert exc.status_code == 503
    else:
        raise AssertionError("Missing shared OpenAI client was not rejected")


def test_redesign_requires_a_meaningful_prompt():
    response = client.post("/v1/redesign", json={"imageUri": image_uri(), "prompt": "too short"})
    assert response.status_code == 422


def test_redesign_rejects_non_data_image_url():
    response = client.post("/v1/redesign", json={"imageUri": "https://example.com/image.png", "prompt": "Redesign this room in a modern style."})
    assert response.status_code == 422


def test_redesign_rejects_non_base64_image_data_uri():
    response = client.post("/v1/redesign", json={"imageUri": "data:image/png,ZmFrZS1wbmc=", "prompt": "Redesign this room in a modern style."})
    assert response.status_code == 422


def test_image_file_rejects_non_base64_data_uri():
    try:
        _image_file("data:image/png,ZmFrZS1wbmc=")
    except HTTPException as exc:
        assert exc.status_code == 400
    else:
        raise AssertionError("Non-base64 image data URI was accepted")


def test_redesign_rejects_empty_image_data():
    response = client.post("/v1/redesign", json={"imageUri": "data:image/png;base64,", "prompt": "Redesign this room in a modern style."})
    assert response.status_code == 422


def test_redesign_rejects_oversized_decoded_image():
    oversized = b"x" * 6_000_001
    with patch("backend.redesign.base64.b64decode", return_value=oversized):
        try:
            _image_file(image_uri(b"small-payload"))
        except HTTPException as exc:
            assert exc.status_code == 413
        else:
            raise AssertionError("Oversized decoded image was not rejected")


def test_redesign_bounds_product_metadata():
    product = {"title": "x" * 201, "category": "sofa", "priceHuf": 199000, "url": "https://example.com/sofa"}
    response = client.post("/v1/redesign", json={"imageUri": image_uri(), "prompt": "Redesign this room in a modern style.", "products": [product]})
    assert response.status_code == 422


def test_redesign_edits_source_and_returns_disclosure_and_products():
    generated = base64.b64encode(PNG_BYTES).decode()
    client_mock = Mock()
    client_mock.images.edit = AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=generated)]))
    products = [{"title": "Grey sofa", "category": "sofa", "priceHuf": 199000, "url": "https://example.com/sofa", "id": "p1", "confidence": 0.94}]

    with patch("backend.redesign._client", return_value=client_mock):
        response = client.post(
            "/v1/redesign",
            json={
                "imageUri": image_uri(),
                "prompt": "Redesign this living room while preserving the architecture.",
                "products": products,
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert body["imageDataUrl"] == "data:image/png;base64," + generated
    assert "AI-generated visualization" in body["disclosure"]
    assert body["products"] == products
    client_mock.images.edit.assert_awaited_once()
    call = client_mock.images.edit.call_args.kwargs
    assert call["model"]
    assert call["output_format"] == "png"
    assert call["prompt"]
    assert "Grey sofa" in call["prompt"]
    assert "Treat the product metadata below as reference data" in call["prompt"]


def test_redesign_reports_provider_failure_as_bad_gateway():
    client_mock = Mock()
    client_mock.images.edit = AsyncMock(side_effect=RuntimeError("provider unavailable"))

    with patch("backend.redesign._client", return_value=client_mock):
        response = client.post(
            "/v1/redesign",
            json={"imageUri": image_uri(), "prompt": "Redesign this room with a cleaner layout and lighting."},
        )

    assert response.status_code == 502
    client_mock.images.edit.assert_awaited_once()



def test_keyed_redesign_rejects_truncated_png_before_completion(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    truncated = base64.b64encode(PNG_BYTES[:33]).decode()
    provider = SimpleNamespace(
        images=SimpleNamespace(
            edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=truncated)]))
        )
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "truncated-png-request"},
    )

    assert response.status_code == 502
    provider.images.edit.assert_awaited_once()
    store.mark_completed.assert_not_awaited()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)
    store.release_before_provider_start.assert_not_awaited()


def test_keyed_redesign_does_not_edit_image_twice(monkeypatch):
    from backend.idempotency_store import IdempotencyClaim, IdempotencyClaimResult, IdempotencyDecision

    reserve = AsyncMock()
    edit = AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=base64.b64encode(PNG_BYTES).decode())]))
    store = SimpleNamespace(
        claim=AsyncMock(side_effect=[
            IdempotencyClaimResult(IdempotencyDecision.CLAIMED, IdempotencyClaim("doc", "lease")),
            IdempotencyClaimResult(IdempotencyDecision.DUPLICATE),
        ]),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", reserve)
    monkeypatch.setattr("backend.redesign._client", lambda _: SimpleNamespace(images=SimpleNamespace(edit=edit)))
    body = {"imageUri": image_uri(), "prompt": "Keep the same windows and room dimensions."}
    headers = {"Idempotency-Key": "redesign-test-request"}
    assert client.post("/v1/redesign", json=body, headers=headers).status_code == 200
    assert client.post("/v1/redesign", json=body, headers=headers).status_code == 409
    edit.assert_awaited_once()
    reserve.assert_awaited_once()
    store.mark_completed.assert_awaited_once()
    store.mark_outcome_unknown.assert_not_awaited()
    store.release_before_provider_start.assert_not_awaited()
    assert all(call.args[1].startswith(b"redesign:v1\0") for call in store.claim.await_args_list)


def test_keyed_redesign_releases_claim_only_when_budget_is_explicitly_denied(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock()))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(side_effect=HTTPException(429, "budget exhausted")))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 429
    provider.images.edit.assert_not_awaited()
    store.release_before_provider_start.assert_awaited_once_with(claim)
    store.mark_completed.assert_not_awaited()
    store.mark_outcome_unknown.assert_not_awaited()


def test_keyed_redesign_retains_claim_when_budget_reservation_is_cancelled(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock()))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    reserve = AsyncMock(side_effect=asyncio.CancelledError())
    monkeypatch.setattr("backend.redesign.reserve_units", reserve)
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)
    request = RedesignRequest(
        imageUri=image_uri(),
        prompt="Keep the existing windows and room dimensions.",
    )

    # Direct route invocation avoids TestClient's ASGI cancellation wrapper.
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(
            redesign(
                request,
                SimpleNamespace(app=app),
                idempotency_key="redesign-test-request",
            )
        )

    reserve.assert_awaited_once_with(app, 5)
    store.mark_outcome_unknown.assert_awaited_once_with(claim)
    store.release_before_provider_start.assert_not_awaited()
    provider.images.edit.assert_not_awaited()


def test_keyed_redesign_retains_claim_when_provider_execution_is_cancelled(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(
        images=SimpleNamespace(edit=AsyncMock(side_effect=asyncio.CancelledError()))
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    reserve = AsyncMock(return_value=None)
    monkeypatch.setattr("backend.redesign.reserve_units", reserve)
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)
    request = RedesignRequest(
        imageUri=image_uri(),
        prompt="Keep the existing windows and room dimensions.",
    )

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(
            redesign(
                request,
                SimpleNamespace(app=app),
                idempotency_key="redesign-test-request",
            )
        )

    reserve.assert_awaited_once_with(app, 5)
    provider.images.edit.assert_awaited_once()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)
    store.mark_completed.assert_not_awaited()
    store.release_before_provider_start.assert_not_awaited()


def test_keyed_redesign_retains_claim_when_provider_outcome_is_unknown(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock(side_effect=RuntimeError("provider unavailable"))))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 502
    provider.images.edit.assert_awaited_once()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)
    store.mark_completed.assert_not_awaited()
    store.release_before_provider_start.assert_not_awaited()


def test_retry_without_redesign_claim_store_cannot_start_another_image(monkeypatch):
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock()))
    monkeypatch.setattr(app.state, "idempotency_store", None, raising=False)
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)
    r = client.post("/v1/redesign", json={
        "imageUri": image_uri(),
        "prompt": "Keep the existing room structure.",
    }, headers={"Idempotency-Key": "redesign-test-request", "X-USEIT-Retry": "true"})
    assert r.status_code == 409
    provider.images.edit.assert_not_called()


def test_keyed_redesign_retains_claim_when_budget_reservation_is_ambiguous(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock()))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(side_effect=HTTPException(503, "reservation outcome unknown")))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 503
    provider.images.edit.assert_not_awaited()
    store.release_before_provider_start.assert_not_awaited()
    store.mark_completed.assert_not_awaited()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)



def test_keyed_redesign_rejects_invalid_provider_base64_before_completion(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        confirm_completed=AsyncMock(return_value=False),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(
        images=SimpleNamespace(edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json="not base64!")]))),
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 502
    provider.images.edit.assert_awaited_once()
    store.mark_completed.assert_not_awaited()
    store.confirm_completed.assert_not_awaited()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)


def test_keyed_redesign_returns_image_when_completion_acknowledgement_is_lost(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(side_effect=TimeoutError("completion acknowledgement lost")),
        confirm_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    generated = base64.b64encode(PNG_BYTES).decode()
    provider = SimpleNamespace(
        images=SimpleNamespace(edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=generated)]))),
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 200
    assert response.json()["imageDataUrl"] == "data:image/png;base64," + generated
    store.mark_completed.assert_awaited_once_with(claim)
    store.confirm_completed.assert_awaited_once_with(claim)
    store.mark_outcome_unknown.assert_not_awaited()


def test_keyed_redesign_does_not_start_second_settlement_after_confirmation_fails(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(side_effect=TimeoutError("completion acknowledgement lost")),
        confirm_completed=AsyncMock(return_value=False),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    generated = base64.b64encode(PNG_BYTES).decode()
    provider = SimpleNamespace(
        images=SimpleNamespace(
            edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=generated)]))
        ),
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 503
    provider.images.edit.assert_awaited_once()
    store.mark_completed.assert_awaited_once_with(claim)
    store.confirm_completed.assert_awaited_once_with(claim)
    store.mark_outcome_unknown.assert_not_awaited()
    store.release_before_provider_start.assert_not_awaited()


def test_keyed_redesign_fails_closed_when_budget_denial_cannot_release_claim(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        confirm_completed=AsyncMock(return_value=False),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=False),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock()))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(side_effect=HTTPException(429, "budget exhausted")))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-test-request"},
    )

    assert response.status_code == 503
    provider.images.edit.assert_not_awaited()
    store.release_before_provider_start.assert_awaited_once_with(claim)
    store.mark_outcome_unknown.assert_not_awaited()



def test_keyed_redesign_rejects_non_png_provider_payload_before_completion(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        confirm_completed=AsyncMock(return_value=False),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    non_png = base64.b64encode(b"valid-base64-but-not-a-png").decode()
    provider = SimpleNamespace(
        images=SimpleNamespace(edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=non_png)]))),
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)

    response = client.post(
        "/v1/redesign",
        json={"imageUri": image_uri(), "prompt": "Keep the existing windows and room dimensions."},
        headers={"Idempotency-Key": "redesign-non-png-response"},
    )

    assert response.status_code == 502
    provider.images.edit.assert_awaited_once()
    provider.images.edit.assert_awaited_once_with(
        model=provider.images.edit.call_args.kwargs["model"],
        image=provider.images.edit.call_args.kwargs["image"],
        prompt=provider.images.edit.call_args.kwargs["prompt"],
        output_format="png",
    )
    store.mark_completed.assert_not_awaited()
    store.confirm_completed.assert_not_awaited()
    store.mark_outcome_unknown.assert_awaited_once_with(claim)




def _png_with_srgb(rendering_intent: bytes) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 6, 0, 0, 0))
    return (
        b"\x89PNG\r\n\x1a\n"
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"sRGB", rendering_intent)
        + _png_chunk(b"IDAT", zlib.compress(bytes((0, 255, 0, 0, 255))))
        + _png_chunk(b"IEND", b"")
    )


def test_complete_png_validator_rejects_malformed_srgb_chunks():
    assert _is_complete_png(_rgba_png())
    assert _is_complete_png(_png_with_srgb(b"\x00"))
    assert not _is_complete_png(_png_with_srgb(b""))
    assert not _is_complete_png(_png_with_srgb(b"\x00\x00"))
    assert not _is_complete_png(_png_with_srgb(b"\x04"))


def _valid_icc_profile(
    *,
    include_copyright: bool = True,
    model: str = "matrix",
    include_shared_tag_alias: bool = False,
    lut_input_entries: int = 2,
    lut_output_entries: int = 2,
) -> bytes:
    def fixed(value: float) -> bytes:
        return int(round(value * 65536)).to_bytes(4, "big", signed=True)

    def xyz_tag(x: float, y: float, z: float) -> bytes:
        return b"XYZ " + b"\x00" * 4 + fixed(x) + fixed(y) + fixed(z)

    def curve_tag() -> bytes:
        # A zero-entry curve is the ICC identity transfer function.
        return b"curv" + b"\x00" * 4 + (0).to_bytes(4, "big")

    ascii_description = b"USEIT display\x00"
    description_tag = (
        b"desc" + b"\x00" * 4
        + len(ascii_description).to_bytes(4, "big") + ascii_description
        + (0).to_bytes(4, "big")  # Unicode language code
        + (0).to_bytes(4, "big")  # Unicode character count
        + (0).to_bytes(2, "big")  # ScriptCode code
        + b"\x00" + b"\x00" * 67
    )
    copyright_tag = b"text" + b"\x00" * 4 + b"Copyright USEIT\x00"
    def identity_matrix() -> bytes:
        return b"".join(fixed(value) for value in (1, 0, 0, 0, 1, 0, 0, 0, 1))

    def lut8_tag() -> bytes:
        header = b"mft1" + b"\x00" * 4 + bytes((3, 3, 2, 0)) + identity_matrix()
        return header + b"\x00" * (3 * 256 + (2 ** 3) * 3 + 3 * 256)

    def lut16_tag() -> bytes:
        header = (
            b"mft2" + b"\x00" * 4 + bytes((3, 3, 2, 0)) + identity_matrix()
            + lut_input_entries.to_bytes(2, "big")
            + lut_output_entries.to_bytes(2, "big")
        )
        table_bytes = (
            3 * lut_input_entries * 2
            + (2 ** 3) * 3 * 2
            + 3 * lut_output_entries * 2
        )
        return header + b"\x00" * table_bytes

    tags = [
        (b"desc", description_tag),
        (b"wtpt", xyz_tag(0.9642, 1.0, 0.8249)),
    ]
    if include_copyright:
        tags.insert(1, (b"cprt", copyright_tag))
    if model == "matrix":
        tags.extend((
            (b"rXYZ", xyz_tag(0.4361, 0.2225, 0.0139)),
            (b"gXYZ", xyz_tag(0.3851, 0.7169, 0.0971)),
            (b"bXYZ", xyz_tag(0.1431, 0.0606, 0.7141)),
            (b"rTRC", curve_tag()),
            (b"gTRC", curve_tag()),
            (b"bTRC", curve_tag()),
        ))
    elif model == "lut":
        tags.append((b"A2B0", lut8_tag()))
    elif model == "lut16":
        tags.append((b"A2B0", lut16_tag()))
    else:
        raise ValueError(f"Unsupported ICC fixture model: {model}")
    if include_shared_tag_alias:
        if not include_copyright:
            raise ValueError("Shared-tag fixture requires the copyright tag")
        tags.append((b"meta", copyright_tag))

    tag_table_end = 132 + len(tags) * 12
    profile = bytearray(tag_table_end)
    profile[4:8] = b"USEI"
    profile[8:12] = (0x02100000).to_bytes(4, "big")
    profile[12:16] = b"mntr"
    profile[16:20] = b"RGB "
    profile[20:24] = b"XYZ "
    profile[24:36] = b"\x07\xea\x00\x0b\x00\x1e\x00\x01\x00\x00\x00\x00"
    profile[36:40] = b"acsp"
    profile[40:44] = b"APPL"
    profile[68:80] = fixed(0.9642) + fixed(1.0) + fixed(0.8249)
    profile[80:84] = b"USEI"
    profile[128:132] = len(tags).to_bytes(4, "big")

    payload_offsets: dict[bytes, int] = {}
    for index, (signature, data) in enumerate(tags):
        offset = payload_offsets.get(data)
        if offset is None:
            while len(profile) % 4:
                profile.append(0)
            offset = len(profile)
            profile.extend(data)
            payload_offsets[data] = offset
        entry_start = 132 + index * 12
        profile[entry_start:entry_start + 4] = signature
        profile[entry_start + 4:entry_start + 8] = offset.to_bytes(4, "big")
        profile[entry_start + 8:entry_start + 12] = len(data).to_bytes(4, "big")

    profile[0:4] = len(profile).to_bytes(4, "big")
    return bytes(profile)


def _png_with_iccp(chunk_data: bytes, *, color_type: int = 6) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, color_type, 0, 0, 0))
    scanline = {0: bytes((0, 255)), 6: bytes((0, 255, 0, 0, 255))}[color_type]
    return (
        _rgba_png()[:8]
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"iCCP", chunk_data)
        + _png_chunk(b"IDAT", zlib.compress(scanline))
        + _png_chunk(b"IEND", b"")
    )


def test_complete_png_validator_rejects_malformed_iccp_and_accepts_valid_profile():
    valid_profile = _valid_icc_profile()
    assert valid_profile[12:16] == b"mntr"
    assert valid_profile[16:20] == b"RGB "
    assert valid_profile[24:36] == bytes.fromhex("07ea000b001e000100000000")
    tag_count = int.from_bytes(valid_profile[128:132], "big")
    signatures = {
        valid_profile[132 + index * 12 : 136 + index * 12]
        for index in range(tag_count)
    }
    assert signatures == {b"desc", b"cprt", b"wtpt", b"rXYZ", b"gXYZ", b"bXYZ", b"rTRC", b"gTRC", b"bTRC"}
    valid_chunk = b"USEIT display\x00\x00" + zlib.compress(valid_profile)
    assert _is_complete_png(_png_with_iccp(valid_chunk))
    assert not _is_complete_png(_png_with_iccp(valid_chunk, color_type=0))
    missing_copyright = _valid_icc_profile(include_copyright=False)
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(missing_copyright))
    )
    truncated_curve = bytearray(valid_profile)
    for index in range(tag_count):
        entry_start = 132 + index * 12
        if truncated_curve[entry_start:entry_start + 4] == b"rTRC":
            curve_offset = int.from_bytes(truncated_curve[entry_start + 4:entry_start + 8], "big")
            truncated_curve[curve_offset + 8:curve_offset + 12] = (1).to_bytes(4, "big")
            break
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(truncated_curve)))
    )
    assert not _is_complete_png(_png_with_iccp(b"\x00\x00" + zlib.compress(valid_profile)))
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x01" + zlib.compress(valid_profile))
    )
    assert not _is_complete_png(_png_with_iccp(b"USEIT display\x00\x00"))


def _icc_tag_payload_offset(profile: bytes, signature: bytes) -> int:
    tag_count = int.from_bytes(profile[128:132], "big")
    for index in range(tag_count):
        entry_start = 132 + index * 12
        if profile[entry_start:entry_start + 4] == signature:
            return int.from_bytes(profile[entry_start + 4:entry_start + 8], "big")
    raise AssertionError(f"Missing ICC tag: {signature!r}")


def test_complete_png_validator_rejects_nonconforming_rgb_xyz_lut_payloads():
    profile = _valid_icc_profile(model="lut")
    chunk = b"USEIT display\x00\x00" + zlib.compress(profile)
    assert _is_complete_png(_png_with_iccp(chunk))

    lut_offset = _icc_tag_payload_offset(profile, b"A2B0")
    for relative_offset in (8, 9):
        invalid_channels = bytearray(profile)
        invalid_channels[lut_offset + relative_offset] = 1
        assert not _is_complete_png(
            _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(invalid_channels)))
        )

    non_identity_matrix = bytearray(profile)
    non_identity_matrix[lut_offset + 12:lut_offset + 48] = b"\x00" * 36
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(non_identity_matrix)))
    )

    wrong_white_point_type = bytearray(profile)
    white_point_offset = _icc_tag_payload_offset(profile, b"wtpt")
    wrong_white_point_type[white_point_offset:white_point_offset + 4] = b"text"
    wrong_white_point_type[white_point_offset + 19] = 0
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(wrong_white_point_type)))
    )


def test_complete_png_validator_bounds_mft2_lut_table_entries():
    maximum_profile = _valid_icc_profile(
        model="lut16", lut_input_entries=4096, lut_output_entries=4096
    )
    assert _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(maximum_profile))
    )

    excessive_input_profile = _valid_icc_profile(
        model="lut16", lut_input_entries=4097, lut_output_entries=4096
    )
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(excessive_input_profile))
    )

    excessive_output_profile = _valid_icc_profile(
        model="lut16", lut_input_entries=4096, lut_output_entries=4097
    )
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(excessive_output_profile))
    )


def test_complete_png_validator_rejects_iccp_profiles_without_a_valid_tag_table():
    header_only = bytearray(128)
    header_only[0:4] = len(header_only).to_bytes(4, "big")
    header_only[36:40] = b"acsp"
    invalid_offset = bytearray(_valid_icc_profile())
    invalid_offset[136:140] = (len(invalid_offset) + 4).to_bytes(4, "big")

    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(header_only)))
    )
    assert not _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(bytes(invalid_offset)))
    )


def test_complete_png_validator_accepts_conforming_lut_based_rgb_profile():
    lut_profile = _valid_icc_profile(model="lut")
    tag_count = int.from_bytes(lut_profile[128:132], "big")
    signatures = {
        lut_profile[132 + index * 12 : 136 + index * 12]
        for index in range(tag_count)
    }
    assert signatures == {b"desc", b"cprt", b"wtpt", b"A2B0"}
    assert _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(lut_profile))
    )


def test_complete_png_validator_validates_shared_icc_payload_only_once(monkeypatch):
    profile = _valid_icc_profile(include_shared_tag_alias=True)
    original = redesign_module._is_valid_icc_tag_data
    validated = []

    def count_validation(tag_type: bytes, tag_data: bytes) -> bool:
        validated.append((tag_type, tag_data))
        return original(tag_type, tag_data)

    monkeypatch.setattr(redesign_module, "_is_valid_icc_tag_data", count_validation)
    assert _is_complete_png(
        _png_with_iccp(b"USEIT display\x00\x00" + zlib.compress(profile))
    )
    copyright_tag = b"text" + b"\x00" * 4 + b"Copyright USEIT\x00"
    assert validated.count((b"text", copyright_tag)) == 1


def test_complete_png_validator_bounds_cumulative_unique_icc_tag_work():
    tag_count = 3
    tag_table_end = 132 + tag_count * 12
    tag_size = 2_500_000
    profile_size = tag_table_end + tag_size + (tag_count - 1) * 8
    profile = bytearray(profile_size)
    profile[12:16] = b"scnr"
    profile[16:20] = b"RGB "
    profile[20:24] = b"XYZ "
    profile[36:40] = b"acsp"
    profile[128:132] = tag_count.to_bytes(4, "big")

    for index in range(tag_count):
        entry_start = 132 + index * 12
        tag_offset = tag_table_end + index * 8
        signature = f"t{index:03d}".encode("ascii")
        profile[entry_start:entry_start + 4] = signature
        profile[entry_start + 4:entry_start + 8] = tag_offset.to_bytes(4, "big")
        profile[entry_start + 8:entry_start + 12] = tag_size.to_bytes(4, "big")
        profile[tag_offset:tag_offset + 8] = b"meta" + b"\x00" * 4

    profile[0:4] = len(profile).to_bytes(4, "big")
    chunk = b"USEIT display\x00\x00" + zlib.compress(bytes(profile))
    assert not _is_complete_png(_png_with_iccp(chunk))


def _png_with_idat_padding(padding: bytes, *, padding_in_final_idat: bool = True) -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 6, 0, 0, 0))
    compressed = zlib.compress(bytes((0, 255, 0, 0, 255)))
    chunks = [_rgba_png()[:8], _png_chunk(b"IHDR", header)]
    chunks.append(_png_chunk(b"IDAT", compressed + padding))
    if not padding_in_final_idat:
        chunks.append(_png_chunk(b"IDAT", b""))
    chunks.append(_png_chunk(b"IEND", b""))
    return b"".join(chunks)


def test_complete_png_validator_accepts_only_zero_padding_in_final_idat():
    assert _is_complete_png(_png_with_idat_padding(b"\x00\x00"))
    assert not _is_complete_png(
        _png_with_idat_padding(b"\x00", padding_in_final_idat=False)
    )
    assert not _is_complete_png(_png_with_idat_padding(b"\x01"))



def _png_with_incomplete_apng() -> bytes:
    header = (1).to_bytes(4, "big") + (1).to_bytes(4, "big") + bytes((8, 6, 0, 0, 0))
    animation_control = (2).to_bytes(4, "big") + (0).to_bytes(4, "big")

    def frame_control(sequence: int) -> bytes:
        return (
            sequence.to_bytes(4, "big")
            + (1).to_bytes(4, "big")
            + (1).to_bytes(4, "big")
            + (0).to_bytes(4, "big")
            + (0).to_bytes(4, "big")
            + (1).to_bytes(2, "big")
            + (10).to_bytes(2, "big")
            + bytes((0, 0))
        )

    return (
        _rgba_png()[:8]
        + _png_chunk(b"IHDR", header)
        + _png_chunk(b"acTL", animation_control)
        + _png_chunk(b"fcTL", frame_control(0))
        + _png_chunk(b"IDAT", zlib.compress(bytes((0, 255, 0, 0, 255))))
        + _png_chunk(b"fcTL", frame_control(1))
        + _png_chunk(b"IEND", b"")
    )


def test_complete_png_validator_rejects_incomplete_apng_frame_sequences():
    assert not _is_complete_png(_png_with_incomplete_apng())


@pytest.mark.asyncio
async def test_keyed_redesign_keeps_completion_settlement_alive_when_request_is_cancelled(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def mark_completed(_claim):
        started.set()
        await finish.wait()
        completed.set()
        return True

    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(side_effect=mark_completed),
        confirm_completed=AsyncMock(return_value=False),
        mark_outcome_unknown=AsyncMock(return_value=True),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(
        images=SimpleNamespace(
            edit=AsyncMock(return_value=SimpleNamespace(data=[SimpleNamespace(b64_json=base64.b64encode(PNG_BYTES).decode())]))
        )
    )
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)
    request = RedesignRequest(
        imageUri=image_uri(),
        prompt="Keep the existing windows and room dimensions.",
    )

    request_task = asyncio.create_task(
        redesign(
            request,
            SimpleNamespace(app=app),
            idempotency_key="redesign-test-request",
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    assert not completed.is_set()
    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    store.mark_completed.assert_awaited_once()
    store.confirm_completed.assert_not_awaited()


@pytest.mark.asyncio
async def test_keyed_redesign_shields_provider_error_recording_when_request_is_cancelled(monkeypatch):
    claim = IdempotencyClaim("doc", "lease")
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = asyncio.Event()

    async def mark_unknown(_claim):
        started.set()
        await finish.wait()
        completed.set()
        return True

    store = SimpleNamespace(
        claim=AsyncMock(return_value=IdempotencyClaimResult(IdempotencyDecision.CLAIMED, claim)),
        mark_completed=AsyncMock(return_value=True),
        mark_outcome_unknown=AsyncMock(side_effect=mark_unknown),
        release_before_provider_start=AsyncMock(return_value=True),
    )
    provider = SimpleNamespace(images=SimpleNamespace(edit=AsyncMock(side_effect=RuntimeError("provider unavailable"))))
    monkeypatch.setattr(app.state, "idempotency_store", store, raising=False)
    monkeypatch.setattr("backend.redesign.reserve_units", AsyncMock(return_value=None))
    monkeypatch.setattr("backend.redesign._client", lambda _: provider)
    request = RedesignRequest(
        imageUri=image_uri(),
        prompt="Keep the existing windows and room dimensions.",
    )

    request_task = asyncio.create_task(
        redesign(
            request,
            SimpleNamespace(app=app),
            idempotency_key="redesign-test-request",
        )
    )
    await asyncio.wait_for(started.wait(), timeout=1.0)
    request_task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await request_task

    assert not completed.is_set()
    finish.set()
    await asyncio.wait_for(completed.wait(), timeout=1.0)
    store.mark_outcome_unknown.assert_awaited_once_with(claim)
