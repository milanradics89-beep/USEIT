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
