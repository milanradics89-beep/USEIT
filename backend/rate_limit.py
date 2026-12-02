from __future__ import annotations

import hmac
import hashlib
import math
import os
import secrets
import time
from collections import deque
from collections.abc import Awaitable, Callable

from fastapi import Request, Response
from fastapi.responses import JSONResponse


PUBLIC_PATHS = frozenset({"/health", "/ready", "/docs", "/openapi.json", "/redoc"})
SESSION_PATH = "/v1/session"
SESSION_CHALLENGE_PATH = "/v1/session/challenge"
DEFAULT_SESSION_RATE_LIMIT = 10
RATE_LIMIT_WINDOW_SECONDS = 60
RATE_LIMIT_WINDOW_MS = RATE_LIMIT_WINDOW_SECONDS * 1000
MAX_MEMORY_RATE_LIMIT_BUCKETS = 10_000

# Redis and memory modes share a rolling 60-second policy. Redis TIME avoids
# worker clock skew; pruning, counting, admission and expiry are one Lua operation.
_REDIS_RATE_LIMIT_SLIDING_WINDOW_SCRIPT = """
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local window_ms = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local cutoff = now_ms - window_ms

redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
local count = redis.call('ZCARD', KEYS[1])
if count >= limit then
  local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
  local retry_ms = window_ms - (now_ms - tonumber(oldest[2]))
  return {0, math.max(1, math.ceil(retry_ms / 1000))}
end

local sequence = redis.call('INCR', KEYS[2])
redis.call('PEXPIRE', KEYS[2], window_ms)
local member = tostring(now_ms) .. ':' .. tostring(sequence)
redis.call('ZADD', KEYS[1], now_ms, member)
redis.call('PEXPIRE', KEYS[1], window_ms)
return {1, 0}
"""


_REDIS_RATE_LIMIT_MULTI_SLIDING_WINDOW_SCRIPT = """
local server_time = redis.call('TIME')
local now_ms = tonumber(server_time[1]) * 1000 + math.floor(tonumber(server_time[2]) / 1000)
local window_ms = tonumber(ARGV[1])
local count = tonumber(ARGV[2])
local cutoff = now_ms - window_ms

-- Check every bucket before writing to any bucket. Redis executes this script
-- atomically, so a rejected shared limit cannot spend the discovery allowance.
for i = 1, count do
  local events_key = KEYS[(i - 1) * 2 + 1]
  local limit = tonumber(ARGV[i + 2])
  redis.call('ZREMRANGEBYSCORE', events_key, '-inf', cutoff)
  local existing = redis.call('ZCARD', events_key)
  if existing >= limit then
    local oldest = redis.call('ZRANGE', events_key, 0, 0, 'WITHSCORES')
    local retry_ms = window_ms - (now_ms - tonumber(oldest[2]))
    return {0, math.max(1, math.ceil(retry_ms / 1000))}
  end
end

for i = 1, count do
  local events_key = KEYS[(i - 1) * 2 + 1]
  local sequence_key = KEYS[(i - 1) * 2 + 2]
  local sequence = redis.call('INCR', sequence_key)
  redis.call('PEXPIRE', sequence_key, window_ms)
  local member = tostring(now_ms) .. ':' .. tostring(sequence)
  redis.call('ZADD', events_key, now_ms, member)
  redis.call('PEXPIRE', events_key, window_ms)
end
return {1, 0}
"""

def configured_rate_limit() -> int:
    try:
        return max(1, int(os.environ.get("USEIT_RATE_LIMIT_PER_MINUTE", "60")))
    except ValueError:
        return 60


def configured_session_rate_limit() -> int:
    try:
        return max(1, int(os.environ.get("USEIT_SESSION_RATE_LIMIT_PER_MINUTE", str(DEFAULT_SESSION_RATE_LIMIT))))
    except ValueError:
        return DEFAULT_SESSION_RATE_LIMIT


def rate_limit_mode() -> str:
    return os.environ.get("USEIT_RATE_LIMIT_MODE", "memory").strip().lower()


def configured_product_discovery_rate_limit() -> int:
    try:
        return max(1, int(os.environ.get("USEIT_PRODUCT_DISCOVERY_RATE_LIMIT_PER_MINUTE", "8")))
    except ValueError:
        return 8




def _client_key(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _limited_response(retry_after_seconds: int = RATE_LIMIT_WINDOW_SECONDS) -> JSONResponse:
    return JSONResponse(
        status_code=429,
        content={"detail": "Rate limit exceeded."},
        headers={"Retry-After": str(max(1, int(retry_after_seconds)))},
    )

async def _redis_allowed(request: Request, limit: int, namespace: str = "rate") -> tuple[bool, int]:
    try:
        from redis.asyncio import Redis
    except ImportError as exc:
        raise RuntimeError("Redis rate limiting is configured but the redis package is unavailable.") from exc

    url = os.environ.get("USEIT_REDIS_URL", "").strip()
    if not url:
        raise RuntimeError("Redis rate limiting requires USEIT_REDIS_URL.")

    app_state = getattr(request.scope.get("app"), "state", None)
    client = getattr(app_state, "redis_client", None)
    owns_client = client is None
    if client is None:
        client = Redis.from_url(
            url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=5.0,
        )
    # Production already requires at least one stable private auth secret.
    secret = os.getenv("USEIT_RATE_KEY_SECRET") or os.getenv("USEIT_SESSION_SECRET") or os.getenv("USEIT_API_KEY")
    host = _client_key(request)
    digest = (hmac.new(secret.encode(), host.encode(), hashlib.sha256).hexdigest()
              if secret else hashlib.sha256(host.encode()).hexdigest())
    events_key = f"useit:{namespace}:{digest}:events"
    sequence_key = f"{events_key}:sequence"
    try:
        result = await client.eval(
            _REDIS_RATE_LIMIT_SLIDING_WINDOW_SCRIPT,
            2,
            events_key,
            sequence_key,
            RATE_LIMIT_WINDOW_MS,
            limit,
        )
        allowed = int(result[0]) == 1
        retry_after = int(result[1])
        return allowed, 0 if allowed else max(1, retry_after)
    finally:
        if owns_client:
            await client.aclose()



async def _redis_allowed_many(
    request: Request,
    rate_limits: list[tuple[str, int]],
) -> tuple[bool, int]:
    """Admit multiple namespaces atomically in one Redis Lua operation."""
    if not rate_limits:
        return True, 0
    if len(rate_limits) == 1:
        namespace, limit = rate_limits[0]
        return await _redis_allowed(request, limit=limit, namespace=namespace)

    try:
        from redis.asyncio import Redis
    except ImportError as exc:
        raise RuntimeError("Redis rate limiting is configured but the redis package is unavailable.") from exc

    url = os.environ.get("USEIT_REDIS_URL", "").strip()
    if not url:
        raise RuntimeError("Redis rate limiting requires USEIT_REDIS_URL.")

    app_state = getattr(request.scope.get("app"), "state", None)
    client = getattr(app_state, "redis_client", None)
    owns_client = client is None
    if client is None:
        client = Redis.from_url(
            url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=5.0,
        )
    secret = os.getenv("USEIT_RATE_KEY_SECRET") or os.getenv("USEIT_SESSION_SECRET") or os.getenv("USEIT_API_KEY")
    host = _client_key(request)
    digest = (
        hmac.new(secret.encode(), host.encode(), hashlib.sha256).hexdigest()
        if secret else hashlib.sha256(host.encode()).hexdigest()
    )
    keys: list[str] = []
    limits: list[int] = []
    for namespace, limit in rate_limits:
        events_key = f"useit:{namespace}:{digest}:events"
        keys.extend((events_key, f"{events_key}:sequence"))
        limits.append(limit)
    try:
        result = await client.eval(
            _REDIS_RATE_LIMIT_MULTI_SLIDING_WINDOW_SCRIPT,
            len(keys),
            *keys,
            RATE_LIMIT_WINDOW_MS,
            len(rate_limits),
            *limits,
        )
        allowed = int(result[0]) == 1
        retry_after = int(result[1])
        return allowed, 0 if allowed else max(1, retry_after)
    finally:
        if owns_client:
            await client.aclose()


async def check_redis_rate_limit_capability(redis_client) -> bool:
    """Exercise the same Redis Lua path used by live rate limiting.

    The unique readiness keys expire automatically; no production rate-limit
    bucket is read, changed, or reset by this probe.
    """
    probe_id = secrets.token_hex(16)
    events_key = f"useit:rate:readiness:{probe_id}:events"
    sequence_key = f"{events_key}:sequence"
    # Check both key-scoped PEXPIRE permissions while the unique probe keys are
    # still absent. Redis does not roll back earlier Lua writes when a later
    # command is denied, so the script must not run until both checks succeed.
    await redis_client.pexpire(events_key, RATE_LIMIT_WINDOW_MS)
    await redis_client.pexpire(sequence_key, RATE_LIMIT_WINDOW_MS)
    first = await redis_client.eval(
        _REDIS_RATE_LIMIT_SLIDING_WINDOW_SCRIPT,
        2,
        events_key,
        sequence_key,
        RATE_LIMIT_WINDOW_MS,
        1,
    )
    second = await redis_client.eval(
        _REDIS_RATE_LIMIT_SLIDING_WINDOW_SCRIPT,
        2,
        events_key,
        sequence_key,
        RATE_LIMIT_WINDOW_MS,
        1,
    )
    try:
        first_allowed, first_retry = first
        second_allowed, second_retry = second
        return (
            int(first_allowed) == 1
            and int(first_retry) == 0
            and int(second_allowed) == 0
            and int(second_retry) > 0
        )
    except (TypeError, ValueError):
        return False


def _prune_expired_buckets(
    buckets: dict[str, dict[str, deque[float]]], cutoff: float
) -> None:
    """Drop inactive clients while keeping all namespaces under one client slot."""
    for client_key, namespaces in list(buckets.items()):
        for namespace, bucket in list(namespaces.items()):
            while bucket and bucket[0] <= cutoff:
                bucket.popleft()
            if not bucket:
                namespaces.pop(namespace, None)
        if not namespaces:
            buckets.pop(client_key, None)


def install_rate_limit(app) -> None:
    # Capacity is bounded by distinct clients, not by client × namespace.
    # Discovery and general requests share one client slot while retaining
    # independent rolling windows inside that slot.
    buckets: dict[str, dict[str, deque[float]]] = {}

    @app.middleware("http")
    async def rate_limit(request: Request, call_next: Callable[[Request], Awaitable[Response]]):
        if request.method == "OPTIONS" or request.url.path in PUBLIC_PATHS:
            return await call_next(request)

        is_session = request.url.path == SESSION_PATH and request.method == "POST"
        is_challenge = request.url.path == SESSION_CHALLENGE_PATH and request.method == "POST"
        is_product_discovery = request.url.path == "/v1/products/discover" and request.method == "POST"

        if is_session or is_challenge:
            rate_limits = [(
                "session-rate" if is_session else "challenge-rate",
                configured_session_rate_limit(),
            )]
        elif is_product_discovery:
            general_limit = configured_rate_limit()
            # Discovery must pass both its dedicated and shared per-IP ceilings.
            # The batch admission below checks and charges them atomically.
            rate_limits = [
                ("product-discovery-rate", min(general_limit, configured_product_discovery_rate_limit())),
                ("rate", general_limit),
            ]
        else:
            rate_limits = [("rate", configured_rate_limit())]

        if request.method == "POST" and request.url.path in {"/v1/analyze", "/v1/useit/analyze", "/v1/redesign"}:
            raw = os.getenv("USEIT_AI_RATE_LIMIT_PER_MINUTE")
            if raw is not None:
                try:
                    ai_limit = max(1, int(raw))
                except ValueError:
                    return JSONResponse(status_code=503, content={"detail": "Invalid AI quota configuration."})
                rate_limits = [(namespace, min(limit, ai_limit)) for namespace, limit in rate_limits]

        mode = rate_limit_mode()
        if len(rate_limits) > 1:
            if mode == "firestore":
                try:
                    allowed, retry_after = await request.app.state.firestore_state.allow_many(
                        rate_limits, _client_key(request)
                    )
                except Exception:
                    return JSONResponse(status_code=503, content={"detail": "Rate limiting is temporarily unavailable."})
                if not allowed:
                    return _limited_response(retry_after)
            elif mode == "redis":
                try:
                    allowed, retry_after = await _redis_allowed_many(request, rate_limits)
                except Exception:
                    return JSONResponse(status_code=503, content={"detail": "Rate limiting is temporarily unavailable."})
                if not allowed:
                    return _limited_response(retry_after)
            else:
                now = time.monotonic()
                client_key = _client_key(request)
                cutoff = now - RATE_LIMIT_WINDOW_SECONDS
                client_buckets = buckets.get(client_key)
                if client_buckets is None:
                    if len(buckets) >= MAX_MEMORY_RATE_LIMIT_BUCKETS:
                        _prune_expired_buckets(buckets, cutoff)
                    if len(buckets) >= MAX_MEMORY_RATE_LIMIT_BUCKETS:
                        return JSONResponse(
                            status_code=503,
                            content={"detail": "Rate limiting capacity is temporarily exhausted."},
                        )
                    client_buckets = {}
                    buckets[client_key] = client_buckets

                # Inspect every namespace first. No bucket is charged unless all
                # limits admit the request.
                for namespace, limit in rate_limits:
                    bucket = client_buckets.get(namespace)
                    if bucket is None:
                        continue
                    while bucket and bucket[0] <= cutoff:
                        bucket.popleft()
                    if not bucket:
                        client_buckets.pop(namespace, None)
                        continue
                    if len(bucket) >= limit:
                        retry_after = math.ceil(bucket[0] + RATE_LIMIT_WINDOW_SECONDS - now)
                        return _limited_response(retry_after)

                for namespace, _limit in rate_limits:
                    client_buckets.setdefault(namespace, deque()).append(now)
        else:
            for namespace, limit in rate_limits:
                if mode == "firestore":
                    try:
                        allowed, retry_after = await request.app.state.firestore_state.allow(
                            namespace, _client_key(request), limit
                        )
                    except Exception:
                        return JSONResponse(status_code=503, content={"detail": "Rate limiting is temporarily unavailable."})
                    if not allowed:
                        return _limited_response(retry_after)
                elif mode == "redis":
                    try:
                        allowed, retry_after = await _redis_allowed(request, limit, namespace)
                    except Exception:
                        return JSONResponse(status_code=503, content={"detail": "Rate limiting is temporarily unavailable."})
                    if not allowed:
                        return _limited_response(retry_after)
                else:
                    now = time.monotonic()
                    client_key = _client_key(request)
                    cutoff = now - RATE_LIMIT_WINDOW_SECONDS
                    client_buckets = buckets.get(client_key)
                    if client_buckets is None:
                        if len(buckets) >= MAX_MEMORY_RATE_LIMIT_BUCKETS:
                            _prune_expired_buckets(buckets, cutoff)
                        if len(buckets) >= MAX_MEMORY_RATE_LIMIT_BUCKETS:
                            return JSONResponse(
                                status_code=503,
                                content={"detail": "Rate limiting capacity is temporarily exhausted."},
                            )
                        client_buckets = {}
                        buckets[client_key] = client_buckets
                    bucket = client_buckets.setdefault(namespace, deque())
                    while bucket and bucket[0] <= cutoff:
                        bucket.popleft()
                    if len(bucket) >= limit:
                        retry_after = math.ceil(bucket[0] + RATE_LIMIT_WINDOW_SECONDS - now)
                        return _limited_response(retry_after)
                    bucket.append(now)

        return await call_next(request)
