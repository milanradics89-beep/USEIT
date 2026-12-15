import { describe, expect, it } from 'vitest';
import { requiresFreshAnalysisConfirmation } from './analysisOutcomePolicy';

describe('analysis outcome confirmation gate', () => {
  it('does not ask for confirmation when no previous outcome is unknown', () => {
    expect(requiresFreshAnalysisConfirmation(false, false)).toBe(false);
  });

  it('requires explicit confirmation before starting a fresh operation after cancellation', () => {
    expect(requiresFreshAnalysisConfirmation(true, false)).toBe(true);
  });

  it('allows a retry of the same operation to reuse its original idempotency key', () => {
    expect(requiresFreshAnalysisConfirmation(true, true)).toBe(false);
  });

  it('does not ask for confirmation for a same-operation retry when the outcome is known', () => {
    expect(requiresFreshAnalysisConfirmation(false, true)).toBe(false);
  });
});
