export const SAFE_SAME_OPERATION_RETRY_WINDOW_MS = 30_000;

export type PreviousAnalysisAttempt = {
  operationId: string;
  startedAt: number;
};

export type GuardedAnalysisAttempt = {
  idempotencyKey: string;
  operationId: string;
  sameOperationRetry: boolean;
  retry: boolean;
  retryStartedAt: number | null;
};

export function isSafeSameOperationRetry(startedAt: number, now: number): boolean {
  return Number.isFinite(startedAt)
    && Number.isFinite(now)
    && startedAt >= 0
    && now >= startedAt
    && now - startedAt < SAFE_SAME_OPERATION_RETRY_WINDOW_MS;
}

export function createGuardedAnalysisAttempt(
  suppliedKey: string | undefined,
  retryRequested: boolean,
  previous: PreviousAnalysisAttempt | undefined,
  now: number,
  createKey: () => string,
): GuardedAnalysisAttempt {
  const sameOperationRetry = Boolean(
    retryRequested && suppliedKey && previous && isSafeSameOperationRetry(previous.startedAt, now)
  );
  const idempotencyKey = sameOperationRetry
    ? suppliedKey!
    : retryRequested || !suppliedKey
      ? createKey()
      : suppliedKey;
  const operationId = sameOperationRetry ? previous!.operationId : createKey();
  return {
    idempotencyKey,
    operationId,
    sameOperationRetry,
    retry: sameOperationRetry,
    retryStartedAt: sameOperationRetry ? previous!.startedAt : null,
  };
}


export function rememberRetryableAttempt(
  registry: Map<string, PreviousAnalysisAttempt>,
  idempotencyKey: string,
  operationId: string,
  startedAt: number,
  maximumEntries = 50,
): void {
  registry.set(idempotencyKey, { operationId, startedAt });
  while (registry.size > maximumEntries) {
    const oldestKey = registry.keys().next().value;
    if (oldestKey === undefined) break;
    registry.delete(oldestKey);
  }
}

export function requiresFreshAnalysisConfirmation(
  outcomeUnknown: boolean,
  sameOperationRetry: boolean,
): boolean {
  return outcomeUnknown && !sameOperationRetry;
}
