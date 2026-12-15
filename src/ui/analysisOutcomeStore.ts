let analysisOutcomeUnknown = false;

// Module-scoped for this JS process: survives Home unmount/remount without
// pretending to survive a full application process restart.
export function getAnalysisOutcomeUnknown(): boolean {
  return analysisOutcomeUnknown;
}

export function setAnalysisOutcomeUnknown(value: boolean): void {
  analysisOutcomeUnknown = value;
}
