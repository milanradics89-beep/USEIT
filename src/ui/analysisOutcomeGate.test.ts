import { describe, expect, it } from 'vitest';
import {
  isSafeSameOperationRetry,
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

  it('does not treat a backwards or invalid monotonic clock as a safe retry', () => {
    expect(isSafeSameOperationRetry(100, 99)).toBe(false);
    expect(isSafeSameOperationRetry(Number.NaN, 200)).toBe(false);
  });
});
