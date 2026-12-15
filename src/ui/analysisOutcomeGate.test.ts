import { describe, expect, it } from 'vitest';
import {
  isSafeSameOperationRetry,
  resolveAnalysisRetryOperation,
  requiresFreshAnalysisConfirmation,
  SAFE_SAME_OPERATION_RETRY_WINDOW_MS,
} from './analysisOutcomePolicy';

describe('analysis outcome confirmation policy', () => {
  it('does not require confirmation when there is no unresolved operation', () => {
    expect(requiresFreshAnalysisConfirmation(false, false)).toBe(false);
  });

  it('requires confirmation before starting a new operation after an uncertain result', () => {
    expect(requiresFreshAnalysisConfirmation(true, false)).toBe(true);
  });

  it('allows an immediate retry of the same operation within the server retention safety window', () => {
    expect(isSafeSameOperationRetry(100, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS - 1)).toBe(true);
    expect(requiresFreshAnalysisConfirmation(true, true)).toBe(false);
  });

  it('requires confirmation once the conservative retry window has expired', () => {
    expect(isSafeSameOperationRetry(100, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS)).toBe(false);
    expect(requiresFreshAnalysisConfirmation(true, false)).toBe(true);
  });

  it('keeps the original idempotency-key deadline after a retry is explicitly confirmed', () => {
    const operations = new Map<string, { operationId: string; originalStartedAt: number }>();
    let sequence = 0;
    const createOperationId = () => 'operation-' + String(++sequence);

    const initial = resolveAnalysisRetryOperation(operations, 'same-key', false, 100, createOperationId);
    const immediateRetry = resolveAnalysisRetryOperation(
      operations, 'same-key', true, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS - 1, createOperationId,
    );
    expect(immediateRetry).toEqual({ operationId: initial.operationId, sameOperationRetry: true });

    const expiredRetry = resolveAnalysisRetryOperation(
      operations, 'same-key', true, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS, createOperationId,
    );
    expect(expiredRetry.sameOperationRetry).toBe(false);
    expect(expiredRetry.operationId).not.toBe(initial.operationId);

    const repeatedExpiredRetry = resolveAnalysisRetryOperation(
      operations, 'same-key', true, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS + 1, createOperationId,
    );
    expect(repeatedExpiredRetry.sameOperationRetry).toBe(false);
    expect(repeatedExpiredRetry.operationId).not.toBe(expiredRetry.operationId);
    expect(operations.get('same-key')?.originalStartedAt).toBe(100);
  });

  it('does not evict an old idempotency key and accidentally restart its retry window', () => {
    const operations = new Map<string, { operationId: string; originalStartedAt: number }>();
    let sequence = 0;
    const createOperationId = () => 'operation-' + String(++sequence);
    resolveAnalysisRetryOperation(operations, 'old-key', false, 100, createOperationId);
    for (let i = 0; i < 80; i += 1) {
      resolveAnalysisRetryOperation(operations, 'key-' + String(i), false, 200 + i, createOperationId);
    }
    const lateRetry = resolveAnalysisRetryOperation(
      operations, 'old-key', true, 100 + SAFE_SAME_OPERATION_RETRY_WINDOW_MS + 1, createOperationId,
    );
    expect(lateRetry.sameOperationRetry).toBe(false);
    expect(operations.get('old-key')?.originalStartedAt).toBe(100);
  });

  it('does not treat a backwards or invalid monotonic clock as a safe retry', () => {
    expect(isSafeSameOperationRetry(100, 99)).toBe(false);
    expect(isSafeSameOperationRetry(Number.NaN, 200)).toBe(false);
  });
});
