export function requiresFreshAnalysisConfirmation(
  outcomeUnknown: boolean,
  sameOperationRetry: boolean,
): boolean {
  return outcomeUnknown && !sameOperationRetry;
}
