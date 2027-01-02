export type RequestPolicy = {
  timeoutMs?: number;
  attempts?: number;
  baseDelayMs?: number;
  beforeFetch?: () => void | Promise<void>;
};

type SessionState = { token: string; expiresAt: number };
const sessionStates = new Map<string, SessionState>();
const sessionPromises = new Map<string, Promise<SessionState | null>>();

// Shared bootstrap has its own cap; the first caller's shorter deadline must not cancel other waiters.
const SESSION_BOOTSTRAP_TIMEOUT_MS = 30_000;

const responseSignalCleanups = new WeakMap<Response, () => void>();

function combineAbortSignals(
  externalSignal: AbortSignal | null | undefined,
  internalSignal: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  if (!externalSignal) return { signal: internalSignal, cleanup: () => undefined };

  const combined = new AbortController();
  const abort = () => {
    if (!combined.signal.aborted) combined.abort();
  };
  if (externalSignal.aborted) abort();
  else externalSignal.addEventListener('abort', abort, { once: true });
  if (internalSignal.aborted) abort();
  else internalSignal.addEventListener('abort', abort, { once: true });

  return {
    signal: combined.signal,
    cleanup: () => {
      externalSignal.removeEventListener('abort', abort);
      internalSignal.removeEventListener('abort', abort);
    },
  };
}

function releaseResponseSignal(response: Response): void {
  const cleanup = responseSignalCleanups.get(response);
  if (!cleanup) return;
  responseSignalCleanups.delete(response);
  cleanup();
}

async function discardResponse(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A timed-out or already-consumed response may reject cancellation.
  } finally {
    releaseResponseSignal(response);
  }
}

function normalizedTimeoutMs(policy: RequestPolicy): number {
  return Number.isFinite(policy.timeoutMs)
    ? Math.min(120_000, Math.max(1_000, policy.timeoutMs!))
    : 30_000;
}

function requestUrl(input: RequestInfo | URL): URL | null {
  try {
    return new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
  } catch {
    return null;
  }
}

function sessionAuthEligible(input: RequestInfo | URL, init: RequestInit): URL | null {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  // Fetch replaces Request.headers when init.headers is supplied; inspect the
  // effective outgoing headers rather than credentials that will be discarded.
  const headers = request && init.headers === undefined
    ? new Headers(request.headers)
    : new Headers(init.headers);
  const method = (init.method ?? request?.method ?? 'GET').toUpperCase();

  if (headers.get('X-API-Key')?.trim() || headers.get('Authorization')?.trim() || method === 'OPTIONS') {
    return null;
  }

  const url = requestUrl(input);
  if (!url || !url.pathname.startsWith('/v1/') || url.pathname === '/v1/session') return null;
  return url;
}

function abortError(): Error {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

// Make retry backoff cancellable so an offline or unmounted client does not
// retain a timer or issue another request after its caller has aborted.
function waitForRetry(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());

  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(abortError());
    };

    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

// Wait for a shared session bootstrap without letting one caller's cancellation
// abort the bootstrap needed by other requests using the same API origin.
function runWithAbort<T>(operation: () => Promise<T>, signal?: AbortSignal | null): Promise<T> {
  if (!signal) return operation();
  if (signal.aborted) return Promise.reject(abortError());

  const promise = operation();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onAbort = () => settle(() => reject(abortError()));

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => settle(() => resolve(value)),
      error => settle(() => reject(error)),
    );
    if (signal.aborted) onAbort();
  });
}


async function obtainSession(url: URL, forceRefresh = false): Promise<SessionState | null> {
  const now = Date.now();
  const cached = sessionStates.get(url.origin);
  if (!forceRefresh && cached && cached.expiresAt > now + 30_000) return cached;

  const existing = sessionPromises.get(url.origin);
  if (existing) return existing;

  const pending = Promise.resolve().then(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SESSION_BOOTSTRAP_TIMEOUT_MS);
    try {
      const response = await fetch(new URL('/v1/session', url.origin), {
        method: 'POST',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const payload: unknown = await response.json();
      if (!payload || typeof payload !== 'object') return null;
      const data = payload as { accessToken?: unknown; expiresAt?: unknown };
      if (typeof data.accessToken !== 'string' || typeof data.expiresAt !== 'number') return null;
      const session = { token: data.accessToken, expiresAt: data.expiresAt * 1000 };
      sessionStates.set(url.origin, session);
      return session;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      if (sessionPromises.get(url.origin) === pending) sessionPromises.delete(url.origin);
    }
  });

  sessionPromises.set(url.origin, pending);
  return pending;
}

function withSessionHeader(input: RequestInfo | URL, init: RequestInit, token: string): RequestInit {
  const request = typeof Request !== 'undefined' && input instanceof Request ? input : null;
  // When init.headers is omitted, Fetch inherits the Request headers. Preserve
  // them while adding the session token instead of replacing them with a
  // one-header object. Explicit init.headers still replaces Request headers.
  const headers = new Headers(init.headers ?? request?.headers);
  headers.set('Authorization', `Bearer ${token}`);
  return { ...init, headers };
}

type FetchAttemptOptions = {
  input: RequestInfo | URL;
  init: RequestInit;
  policy: RequestPolicy;
  timeoutMs: number;
  requestSignal: AbortSignal | null | undefined;
  sessionUrl: URL | null;
  requestForSessionRetry: Request | null;
};

async function retryAfterSessionRefresh(
  response: Response,
  options: FetchAttemptOptions,
  signal: AbortSignal,
): Promise<Response | null> {
  const { input, init, policy, timeoutMs, requestSignal, sessionUrl, requestForSessionRetry } = options;
  if (response.status !== 401 || !sessionUrl) return null;

  sessionStates.delete(sessionUrl.origin);
  const refreshed = await runWithAbort(() => obtainSession(sessionUrl, true), signal);
  if (!refreshed) return null;

  await discardResponse(response);
  const retryController = new AbortController();
  const retryTimer = setTimeout(() => retryController.abort(), timeoutMs);
  const retrySignal = combineAbortSignals(requestSignal, retryController.signal);
  let preserveRetryCleanup = false;
  try {
    if (policy.beforeFetch) await policy.beforeFetch();
    const retryResponse = await fetch(
      requestForSessionRetry ?? input,
      { ...withSessionHeader(input, init, refreshed.token), signal: retrySignal.signal },
    );
    if (retryResponse.body) {
      responseSignalCleanups.set(retryResponse, retrySignal.cleanup);
      preserveRetryCleanup = true;
    }
    return retryResponse;
  } finally {
    clearTimeout(retryTimer);
    if (!preserveRetryCleanup) retrySignal.cleanup();
  }
}

async function performFetchAttempt(options: FetchAttemptOptions): Promise<Response> {
  const { input, init, policy, timeoutMs, requestSignal, sessionUrl } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const linkedSignal = combineAbortSignals(requestSignal, controller.signal);
  let preserveSignalCleanup = false;
  try {
    let requestInit = init;
    if (sessionUrl) {
      const session = await runWithAbort(() => obtainSession(sessionUrl), linkedSignal.signal);
      if (session) requestInit = withSessionHeader(input, init, session.token);
    }
    if (policy.beforeFetch) await policy.beforeFetch();
    const response = await fetch(input, { ...requestInit, signal: linkedSignal.signal });
    const refreshedResponse = await retryAfterSessionRefresh(response, options, linkedSignal.signal);
    const finalResponse = refreshedResponse ?? response;
    if (!refreshedResponse && finalResponse.body) {
      responseSignalCleanups.set(finalResponse, linkedSignal.cleanup);
      preserveSignalCleanup = true;
    }
    return finalResponse;
  } finally {
    clearTimeout(timer);
    if (!preserveSignalCleanup) linkedSignal.cleanup();
  }
}

type FetchPolicyOptions = FetchAttemptOptions & {
  attempts: number;
  baseDelayMs: number;
  retryAllowed: boolean;
};

function getRequestSignal(input: RequestInfo | URL, init: RequestInit): AbortSignal | null | undefined {
  if (init.signal !== undefined) return init.signal;
  if (typeof Request !== 'undefined' && input instanceof Request) return input.signal;
  return undefined;
}

function getRequestMethod(input: RequestInfo | URL, init: RequestInit): string {
  if (init.method) return init.method.toUpperCase();
  if (typeof Request !== 'undefined' && input instanceof Request) return input.method.toUpperCase();
  return 'GET';
}

function getRetryableMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function getSessionRetryRequest(sessionUrl: URL | null, input: RequestInfo | URL): Request | null {
  if (!sessionUrl || typeof Request === 'undefined' || !(input instanceof Request)) return null;
  return input.clone();
}

function getAttemptCount(policy: RequestPolicy): number {
  if (!Number.isInteger(policy.attempts)) return 2;
  return Math.min(4, Math.max(1, policy.attempts as number));
}

function getRetryDelay(policy: RequestPolicy): number {
  if (!Number.isFinite(policy.baseDelayMs)) return 500;
  return Math.min(5_000, Math.max(0, policy.baseDelayMs as number));
}

export function createFetchPolicyOptions(
  input: RequestInfo | URL,
  init: RequestInit = {},
  policy: RequestPolicy = {},
): FetchPolicyOptions {
  const sessionUrl = sessionAuthEligible(input, init);
  return {
    input,
    init,
    policy,
    timeoutMs: normalizedTimeoutMs(policy),
    requestSignal: getRequestSignal(input, init),
    sessionUrl,
    requestForSessionRetry: getSessionRetryRequest(sessionUrl, input),
    attempts: getAttemptCount(policy),
    baseDelayMs: getRetryDelay(policy),
    retryAllowed: getRetryableMethod(getRequestMethod(input, init)),
  };
}

type FetchAttemptResult =
  | { kind: 'response'; response: Response }
  | { kind: 'error'; error: unknown };

async function tryFetchPolicyAttempt(options: FetchPolicyOptions): Promise<FetchAttemptResult> {
  try {
    return { kind: 'response', response: await performFetchAttempt(options) };
  } catch (error) {
    return { kind: 'error', error };
  }
}

function isFinalFetchResponse(
  response: Response,
  attempt: number,
  options: FetchPolicyOptions,
): boolean {
  return response.ok
    || response.status < 500
    || !options.retryAllowed
    || attempt === options.attempts - 1;
}

function isFinalFetchError(attempt: number, options: FetchPolicyOptions): boolean {
  return !options.retryAllowed
    || attempt === options.attempts - 1
    || options.requestSignal?.aborted === true;
}

async function runFetchAttempts(options: FetchPolicyOptions): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < options.attempts; attempt++) {
    const result = await tryFetchPolicyAttempt(options);
    if (result.kind === 'error') {
      lastError = result.error;
      if (isFinalFetchError(attempt, options)) break;
    } else {
      if (isFinalFetchResponse(result.response, attempt, options)) return result.response;
      lastError = new Error(`Transient API error (${result.response.status}).`);
      await discardResponse(result.response);
    }
    await waitForRetry(options.baseDelayMs * 2 ** attempt, options.requestSignal);
  }

  throw lastError instanceof Error ? lastError : new Error('Intelligence request failed.');
}

export async function fetchWithPolicy(input: RequestInfo | URL, init: RequestInit = {}, policy: RequestPolicy = {}): Promise<Response> {
  return runFetchAttempts(createFetchPolicyOptions(input, init, policy));
}

export async function fetchJsonWithPolicy(
  input: RequestInfo | URL,
  init: RequestInit = {},
  policy: RequestPolicy = {},
  options: { requireJsonContentType?: boolean } = {},
): Promise<{ response: Response; payload?: unknown; parseError?: unknown }> {
  const timeoutMs = normalizedTimeoutMs(policy);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestSignal = init.signal ?? (typeof Request !== 'undefined' && input instanceof Request ? input.signal : undefined);
  const linkedSignal = combineAbortSignals(requestSignal, controller.signal);
  try {
    const response = await fetchWithPolicy(input, { ...init, signal: linkedSignal.signal }, policy);
    const hasJsonContentType = response.headers.get('content-type')?.includes('application/json') ?? false;
    if (!response.ok || (options.requireJsonContentType && !hasJsonContentType)) {
      await discardResponse(response);
      return { response };
    }

    try {
      return { response, payload: await response.json() };
    } catch (error) {
      if (error instanceof SyntaxError) return { response, parseError: error };
      throw error;
    } finally {
      releaseResponseSignal(response);
    }
  } finally {
    clearTimeout(timer);
    linkedSignal.cleanup();
  }
}
