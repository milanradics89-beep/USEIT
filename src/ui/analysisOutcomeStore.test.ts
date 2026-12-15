import { afterEach, describe, expect, it } from 'vitest';
import { getAnalysisOutcomeUnknown, setAnalysisOutcomeUnknown } from './analysisOutcomeStore';

afterEach(() => setAnalysisOutcomeUnknown(false));

describe('process-scoped analysis outcome marker', () => {
  it('retains an unknown outcome across independent reads such as a Home remount', () => {
    setAnalysisOutcomeUnknown(true);
    expect(getAnalysisOutcomeUnknown()).toBe(true);
    expect(getAnalysisOutcomeUnknown()).toBe(true);
  });

  it('clears only when explicitly resolved', () => {
    setAnalysisOutcomeUnknown(true);
    setAnalysisOutcomeUnknown(false);
    expect(getAnalysisOutcomeUnknown()).toBe(false);
  });
});
