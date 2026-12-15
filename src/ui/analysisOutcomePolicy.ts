export const SAFE_SAME_OPERATION_RETRY_WINDOW_MS = 30_000;

export function isSafeSameOperationRetry(startedAt: number, now: number): boolean {
  return Number.isFinite(startedAt)
    && Number.isFinite(now)
    && startedAt >= 0
    && now >= startedAt
    && now - startedAt < SAFE_SAME_OPERATION_RETRY_WINDOW_MS;
}

export function requiresFreshAnalysisConfirmation(
  outcomeUnknown: boolean,
  sameOperationRetry: boolean,
): boolean {
  return outcomeUnknown && !sameOperationRetry;
}

export type AnalysisRetryOperationState = {
  operationId: string;
  originalStartedAt: number;
};

export function resolveAnalysisRetryOperation(
  operations: Map<string, AnalysisRetryOperationState>,
  idempotencyKey: string,
  retry: boolean,
  now: number,
  createOperationId: () => string,
): { operationId: string; sameOperationRetry: boolean } {
  const previous = operations.get(idempotencyKey);
  const sameOperationRetry = Boolean(
    retry && previous && isSafeSameOperationRetry(previous.originalStartedAt, now)
  );
  const operationId = sameOperationRetry && previous
    ? previous.operationId
    : createOperationId();

  operations.set(idempotencyKey, {
    operationId,
    originalStartedAt: previous?.originalStartedAt ?? now,
  });

  return { operationId, sameOperationRetry };
}
