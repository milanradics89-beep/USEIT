import { describe, expect, it } from 'vitest';
import { createGuardedAnalysisAttempt, isSafeSameOperationRetry } from './analysisOutcomePolicy';

describe('analysis operation retry safety', () => {
  it('reuses the original key, operation ID and start time only inside the retry window', () => {
    const attempt = createGuardedAnalysisAttempt(
      'original-key', true, { operationId: 'original-operation', startedAt: 1000 }, 20_000,
      () => 'unexpected-new-key',
    );
    expect(attempt).toEqual({
      idempotencyKey: 'original-key',
      operationId: 'original-operation',
      sameOperationRetry: true,
      retry: true,
      retryStartedAt: 1000,
    });
  });

  it('rotates both identifiers after the retry window', () => {
    const ids = ['new-idempotency-key', 'new-operation-id'];
    const attempt = createGuardedAnalysisAttempt(
      'original-key', true, { operationId: 'original-operation', startedAt: 1000 }, 31_001,
      () => ids.shift()!,
    );
    expect(attempt).toEqual({
      idempotencyKey: 'new-idempotency-key',
      operationId: 'new-operation-id',
      sameOperationRetry: false,
      retry: false,
      retryStartedAt: null,
    });
  });

  it('fails closed to a fresh identity if retry metadata is unavailable', () => {
    const ids = ['new-idempotency-key', 'new-operation-id'];
    const attempt = createGuardedAnalysisAttempt('lost-key', true, undefined, 10_000, () => ids.shift()!);
    expect(attempt.sameOperationRetry).toBe(false);
    expect(attempt.idempotencyKey).toBe('new-idempotency-key');
    expect(attempt.retry).toBe(false);
  });

  it('rejects invalid or reversed monotonic timestamps', () => {
    expect(isSafeSameOperationRetry(10, 9)).toBe(false);
    expect(isSafeSameOperationRetry(Number.NaN, 20)).toBe(false);
    expect(isSafeSameOperationRetry(0, 30_000)).toBe(false);
  });
});
