from __future__ import annotations

import asyncio
import os
import uuid
import hashlib
from collections import deque

import pytest
import redis.asyncio as redis_asyncio
from fastapi import FastAPI
from fastapi.testclient import TestClient
from redis.asyncio import Redis
from starlette.requests import Request

from backend.rate_limit import (
    MAX_MEMORY_RATE_LIMIT_BUCKETS,
    _prune_expired_buckets,
    _redis_allowed,
    _redis_allowed_many,
    install_rate_limit,
)


def test_rate_limit_returns_429_after_configured_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "2")
    app = FastAPI()

    @app.get("/v1/test")
    async def test_endpoint():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.get("/v1/test").status_code == 200
    assert client.get("/v1/test").status_code == 200
    response = client.get("/v1/test")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "60"


def test_session_endpoint_uses_dedicated_lower_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "60")
    monkeypatch.setenv("USEIT_SESSION_RATE_LIMIT_PER_MINUTE", "2")
    app = FastAPI()

    @app.post("/v1/session")
    async def session():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/session").status_code == 200
    assert client.post("/v1/session").status_code == 200
    response = client.post("/v1/session")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "60"


def test_product_discovery_uses_a_dedicated_lower_per_ip_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "memory")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "60")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "2")
    app = FastAPI()

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/products/discover").status_code == 200
    assert client.post("/v1/products/discover").status_code == 200
    response = client.post("/v1/products/discover")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "60"



def test_product_discovery_also_consumes_the_shared_per_ip_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "memory")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "2")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "8")
    app = FastAPI()

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    @app.post("/v1/useit/analyze")
    async def analyze():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/products/discover").status_code == 200
    assert client.post("/v1/products/discover").status_code == 200
    response = client.post("/v1/useit/analyze")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "60"


def test_product_discovery_rejection_does_not_consume_shared_per_ip_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "memory")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "2")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "1")
    app = FastAPI()

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    @app.post("/v1/useit/analyze")
    async def analyze():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/products/discover").status_code == 200
    assert client.post("/v1/products/discover").status_code == 429
    # The rejected discovery did not consume the shared bucket.
    assert client.post("/v1/useit/analyze").status_code == 200
    assert client.post("/v1/useit/analyze").status_code == 429



def test_product_discovery_shared_rejection_does_not_consume_dedicated_quota(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "memory")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "1")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "1")
    app = FastAPI()

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    @app.post("/v1/useit/analyze")
    async def analyze():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/useit/analyze").status_code == 200
    # The shared bucket rejects discovery. The dedicated bucket must not be
    # debited by that rejected request.
    assert client.post("/v1/products/discover").status_code == 429

    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "2")
    assert client.post("/v1/products/discover").status_code == 200


def test_product_discovery_store_failure_does_not_consume_shared_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "firestore")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "2")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "1")
    app = FastAPI()

    class FailingDiscoveryStore:
        def __init__(self):
            self.quotas = []

        async def allow_many(self, quotas, client_key):
            self.quotas.append(quotas)
            raise RuntimeError("atomic quota store unavailable")

    store = FailingDiscoveryStore()
    app.state.firestore_state = store

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    install_rate_limit(app)
    response = TestClient(app).post("/v1/products/discover")

    assert response.status_code == 503
    assert store.quotas == [[("product-discovery-rate", 1), ("rate", 2)]]

def test_general_rate_limit_does_not_consume_session_bucket(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "1")
    monkeypatch.setenv("USEIT_SESSION_RATE_LIMIT_PER_MINUTE", "1")
    app = FastAPI()

    @app.get("/v1/test")
    async def test_endpoint():
        return {"ok": True}

    @app.post("/v1/session")
    async def session():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.get("/v1/test").status_code == 200
    assert client.post("/v1/session").status_code == 200
    assert client.get("/v1/test").status_code == 429
    assert client.post("/v1/session").status_code == 429


def test_rate_limit_does_not_block_options_or_public_paths(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "1")
    app = FastAPI()

    @app.options("/v1/test")
    async def options_endpoint():
        return {"ok": True}

    @app.get("/health")
    async def health():
        return {"status": "ok"}

    @app.get("/ready")
    async def ready():
        return {"status": "ready"}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.options("/v1/test").status_code == 200
    assert client.get("/health").status_code == 200
    assert client.get("/ready").status_code == 200


def test_memory_rate_limit_prunes_expired_namespaces_without_dropping_active_clients():
    buckets = {
        "expired": {"rate": deque([1.0, 2.0])},
        "active": {"rate": deque([95.0, 99.0]), "product-discovery-rate": deque([98.0])},
        "empty": {"session-rate": deque()},
    }

    _prune_expired_buckets(buckets, cutoff=90.0)

    assert "expired" not in buckets
    assert "empty" not in buckets
    assert list(buckets["active"]["rate"]) == [95.0, 99.0]
    assert list(buckets["active"]["product-discovery-rate"]) == [98.0]


def test_memory_rate_limit_bucket_capacity_is_bounded():
    assert MAX_MEMORY_RATE_LIMIT_BUCKETS == 10_000


def test_memory_discovery_namespaces_share_one_client_capacity_slot(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_MODE", "memory")
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "60")
    monkeypatch.setenv("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "8")
    monkeypatch.setattr("backend.rate_limit.MAX_MEMORY_RATE_LIMIT_BUCKETS", 1)
    app = FastAPI()

    @app.post("/v1/products/discover")
    async def discover():
        return {"ok": True}

    @app.post("/v1/useit/analyze")
    async def analyze():
        return {"ok": True}

    install_rate_limit(app)
    client = TestClient(app)

    # Both namespaces for one client must fit in one bounded client slot.
    assert client.post("/v1/products/discover").status_code == 200
    assert client.post("/v1/useit/analyze").status_code == 200

    # A second distinct client still fails closed when the bounded table is full.
    other_client = TestClient(app, client=("198.51.100.7", 12345))
    response = other_client.post("/v1/useit/analyze")
    assert response.status_code == 503



def test_session_challenge_uses_dedicated_lower_rate_limit(monkeypatch):
    monkeypatch.setenv("USEIT_RATE_LIMIT_PER_MINUTE", "60")
    monkeypatch.setenv("USEIT_SESSION_RATE_LIMIT_PER_MINUTE", "2")
    app = FastAPI()

    @app.post("/v1/session/challenge")
    async def challenge():
        return {"challenge": "ok"}

    install_rate_limit(app)
    client = TestClient(app)

    assert client.post("/v1/session/challenge").status_code == 200
    assert client.post("/v1/session/challenge").status_code == 200
    response = client.post("/v1/session/challenge")
    assert response.status_code == 429
    assert response.headers["Retry-After"] == "60"



def _redis_test_request(host: str = "203.0.113.42") -> Request:
    return Request(
        {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": "/v1/test",
            "raw_path": b"/v1/test",
            "query_string": b"",
            "headers": [],
            "client": (host, 12345),
            "server": ("testserver", 80),
        }
    )


def _redis_integration_url() -> str:
    url = os.environ.get("USEIT_TEST_REDIS_URL", "").strip()
    if not url:
        pytest.skip("USEIT_TEST_REDIS_URL is not configured; real Redis integration test skipped.")
    return url


@pytest.mark.asyncio
async def test_redis_rate_limit_uses_atomic_sliding_window_and_bounded_timeouts(monkeypatch):
    captured = {}

    class FakeRedis:
        async def eval(self, script, numkeys, events_key, sequence_key, window_ms, limit):
            captured.update({
                "script": script, "numkeys": numkeys, "events_key": events_key,
                "sequence_key": sequence_key, "window_ms": window_ms, "limit": limit,
            })
            return [1, 0]

        async def aclose(self):
            captured["closed"] = True

    def fake_from_url(cls, url, **kwargs):
        captured["url"] = url
        captured["kwargs"] = kwargs
        return FakeRedis()

    monkeypatch.setattr(redis_asyncio.Redis, "from_url", classmethod(fake_from_url))
    monkeypatch.setenv("USEIT_REDIS_URL", "redis://redis.example.test:6379/0")
    allowed, retry_after = await _redis_allowed(_redis_test_request(), limit=5, namespace="unit-test")

    assert allowed is True
    assert retry_after == 0
    assert captured["url"] == "redis://redis.example.test:6379/0"
    assert captured["kwargs"] == {"decode_responses": True, "socket_connect_timeout": 2.0, "socket_timeout": 5.0}
    assert captured["numkeys"] == 2
    assert "203.0.113.42" not in captured["events_key"]
    assert captured["events_key"].startswith("useit:unit-test:")
    assert captured["sequence_key"] == captured["events_key"] + ":sequence"
    assert captured["window_ms"] == 60_000
    assert captured["limit"] == 5
    for command in ("TIME", "ZREMRANGEBYSCORE", "ZCARD", "ZRANGE", "INCR", "ZADD", "PEXPIRE"):
        assert f"redis.call('{command}'" in captured["script"]
    assert captured["closed"] is True



@pytest.mark.asyncio
async def test_redis_multi_namespace_admission_checks_all_buckets_before_writing(monkeypatch):
    captured = {}

    class FakeRedis:
        async def eval(self, script, numkeys, *keys_and_args):
            captured.update({"script": script, "numkeys": numkeys, "args": keys_and_args})
            return [0, 7]

        async def aclose(self):
            captured["closed"] = True

    def fake_from_url(cls, url, **kwargs):
        captured["url"] = url
        return FakeRedis()

    monkeypatch.setattr(redis_asyncio.Redis, "from_url", classmethod(fake_from_url))
    monkeypatch.setenv("USEIT_REDIS_URL", "redis://redis.example.test:6379/0")
    allowed, retry_after = await _redis_allowed_many(
        _redis_test_request(),
        [("product-discovery-rate", 1), ("rate", 2)],
    )

    assert allowed is False
    assert retry_after == 7
    assert captured["numkeys"] == 4
    args = captured["args"]
    keys, values = args[:4], args[4:]
    assert keys[0].startswith("useit:product-discovery-rate:")
    assert keys[1] == keys[0] + ":sequence"
    assert keys[2].startswith("useit:rate:")
    assert keys[3] == keys[2] + ":sequence"
    assert values == (60_000, 2, 1, 2)
    check_loop = captured["script"].index("for i = 1, count do")
    write_loop = captured["script"].index("for i = 1, count do", check_loop + 1)
    assert captured["script"].index("return {0") < write_loop
    assert captured["script"].index("redis.call('INCR'") > write_loop
    assert captured["closed"] is True


@pytest.mark.asyncio
async def test_redis_rate_limit_reuses_application_pool_without_closing_it(monkeypatch):
    captured = {}

    class FakeRedis:
        async def eval(self, *args):
            captured["eval"] = True
            return [1, 0]

        async def aclose(self):
            captured["closed"] = True

    app = FastAPI()
    shared_client = FakeRedis()
    app.state.redis_client = shared_client
    request = _redis_test_request()
    request.scope["app"] = app

    def unexpected_from_url(cls, *args, **kwargs):
        pytest.fail("Rate limiting must reuse the application-scoped Redis pool.")

    monkeypatch.setattr(redis_asyncio.Redis, "from_url", classmethod(unexpected_from_url))
    monkeypatch.setenv("USEIT_REDIS_URL", "redis://redis.example.test:6379/0")

    allowed, retry_after = await _redis_allowed(request, limit=5, namespace="shared-pool-test")

    assert allowed is True
    assert retry_after == 0
    assert captured["eval"] is True
    assert "closed" not in captured


@pytest.mark.asyncio
async def test_redis_rate_limit_enforces_sliding_window_across_minute_boundary(monkeypatch):
    url = _redis_integration_url()
    namespace = f"test-rate-window-{uuid.uuid4().hex}"
    host = "203.0.113.42"
    request = _redis_test_request(host)
    monkeypatch.setenv("USEIT_REDIS_URL", url)
    client = Redis.from_url(url, decode_responses=True, socket_connect_timeout=2.0, socket_timeout=5.0)
    for secret in ("USEIT_RATE_KEY_SECRET", "USEIT_SESSION_SECRET", "USEIT_API_KEY"):
        monkeypatch.delenv(secret, raising=False)
    events_key = f"useit:{namespace}:{hashlib.sha256(host.encode()).hexdigest()}:events"
    sequence_key = f"{events_key}:sequence"

    try:
        await client.ping()
        seconds, microseconds = await client.time()
        now_ms = seconds * 1000 + microseconds // 1000
        await client.zadd(events_key, {
            "request-before-boundary-1": now_ms - 59_000,
            "request-before-boundary-2": now_ms - 58_000,
        })
        await client.pexpire(events_key, 60_000)

        allowed, retry_after = await _redis_allowed(request, limit=2, namespace=namespace)
        assert allowed is False
        assert 1 <= retry_after <= 2

        await client.zadd(events_key, {"request-before-boundary-1": now_ms - 60_001})
        allowed, retry_after = await _redis_allowed(request, limit=2, namespace=namespace)

        assert allowed is True
        assert retry_after == 0
        assert await client.zcard(events_key) == 2
        assert 1 <= await client.pttl(events_key) <= 60_000
        assert 1 <= await client.pttl(sequence_key) <= 60_000
    finally:
        await client.delete(events_key, sequence_key)
        await client.aclose()


@pytest.mark.asyncio
async def test_redis_rate_limit_is_atomic_across_independent_clients(monkeypatch):
    url = _redis_integration_url()
    namespace = f"test-rate-limit-{uuid.uuid4().hex}"
    host = "203.0.113.42"
    request = _redis_test_request(host)
    monkeypatch.setenv("USEIT_REDIS_URL", url)
    client = Redis.from_url(url, decode_responses=True, socket_connect_timeout=2.0, socket_timeout=5.0)
    for secret in ("USEIT_RATE_KEY_SECRET", "USEIT_SESSION_SECRET", "USEIT_API_KEY"):
        monkeypatch.delenv(secret, raising=False)
    events_key = f"useit:{namespace}:{hashlib.sha256(host.encode()).hexdigest()}:events"
    sequence_key = f"{events_key}:sequence"

    try:
        await client.ping()
        outcomes = await asyncio.gather(
            *(_redis_allowed(request, limit=7, namespace=namespace) for _ in range(32))
        )
        assert sum(allowed for allowed, _ in outcomes) == 7
        assert await client.zcard(events_key) == 7
        assert await client.get(sequence_key) == "7"
        assert 1 <= await client.pttl(events_key) <= 60_000
        assert 1 <= await client.pttl(sequence_key) <= 60_000
    finally:
        await client.delete(events_key, sequence_key)
        await client.aclose()


@pytest.mark.asyncio
async def test_redis_multi_namespace_rejection_does_not_consume_other_bucket(monkeypatch):
    url = _redis_integration_url()
    namespace = f"test-rate-multi-{uuid.uuid4().hex}"
    discovery_namespace = f"{namespace}-discovery"
    shared_namespace = f"{namespace}-shared"
    host = "203.0.113.42"
    request = _redis_test_request(host)
    monkeypatch.setenv("USEIT_REDIS_URL", url)
    client = Redis.from_url(url, decode_responses=True, socket_connect_timeout=2.0, socket_timeout=5.0)
    for secret in ("USEIT_RATE_KEY_SECRET", "USEIT_SESSION_SECRET", "USEIT_API_KEY"):
        monkeypatch.delenv(secret, raising=False)
    digest = hashlib.sha256(host.encode()).hexdigest()
    keys = []
    for name in (discovery_namespace, shared_namespace):
        events_key = f"useit:{name}:{digest}:events"
        keys.extend((events_key, f"{events_key}:sequence"))

    try:
        await client.ping()
        assert await _redis_allowed(request, limit=1, namespace=shared_namespace) == (True, 0)
        allowed, retry_after = await _redis_allowed_many(
            request,
            [(discovery_namespace, 1), (shared_namespace, 1)],
        )
        assert not allowed and 1 <= retry_after <= 60
        assert await client.zcard(keys[0]) == 0
        assert await client.exists(keys[1]) == 0

        await client.delete(keys[2], keys[3])
        assert await _redis_allowed_many(
            request,
            [(discovery_namespace, 1), (shared_namespace, 1)],
        ) == (True, 0)
        assert await client.zcard(keys[0]) == 1
        assert await client.zcard(keys[2]) == 1
    finally:
        await client.delete(*keys)
        await client.aclose()


