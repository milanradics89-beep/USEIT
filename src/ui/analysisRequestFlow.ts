import { AnalysisConfirmationRequiredError } from '../core/intelligence/analysisOperationJournal';
import { SameOperationRetryWindowExpiredError } from '../core/intelligence/retryEligibility';

export type AnalysisRequestFlowOutcome =
  | 'completed'
  | 'completed-unresolved'
  | 'failed'
  | 'stale'
  | 'confirmation-required';

export async function executeAnalysisRequestFlow<TResponse>({
  isCurrent,
  persistDispatchIntent,
  resolvePreDispatchIntentOnStale,
  request,
  resolvePersistedOutcome,
  onSuccess,
  onUnknownOutcome,
  onResolveFailure,
  onConfirmationRequired,
}: {
  isCurrent: () => boolean;
  persistDispatchIntent: () => Promise<string>;
  resolvePreDispatchIntentOnStale: boolean;
  request: () => Promise<TResponse>;
  resolvePersistedOutcome: (operationId: string) => Promise<void>;
  onSuccess: (response: TResponse) => void;
  onUnknownOutcome: (error: unknown) => void;
  onResolveFailure: () => void;
  onConfirmationRequired: (reason: 'unresolved-operation' | 'retry-window-expired') => void;
}): Promise<AnalysisRequestFlowOutcome> {
  let operationId: string;
  try {
    operationId = await persistDispatchIntent();
  } catch (error) {
    if (!isCurrent()) return 'stale';
    if (error instanceof AnalysisConfirmationRequiredError) {
      onConfirmationRequired('unresolved-operation');
      return 'confirmation-required';
    }
    onUnknownOutcome(error);
    return 'failed';
  }

  if (!isCurrent()) {
    // A brand-new intent has not reached the provider and can be cleared.
    // A same-operation retry reuses an older pending record, which must stay
    // unresolved because the original request may already have been accepted.
    if (resolvePreDispatchIntentOnStale) {
      try {
        await resolvePersistedOutcome(operationId);
      } catch {
        // Preserve the pending record; a later launch will require confirmation.
      }
    }
    return 'stale';
  }

  let response: TResponse;
  try {
    response = await request();
  } catch (error) {
    if (!isCurrent()) return 'stale';
    if (error instanceof SameOperationRetryWindowExpiredError) {
      onConfirmationRequired('retry-window-expired');
      return 'confirmation-required';
    }
    onUnknownOutcome(error);
    return 'failed';
  }

  if (!isCurrent()) return 'stale';

  let resolved = true;
  try {
    await resolvePersistedOutcome(operationId);
  } catch {
    resolved = false;
  }

  if (!isCurrent()) return 'stale';
  onSuccess(response);
  if (!resolved) onResolveFailure();
  return resolved ? 'completed' : 'completed-unresolved';
}
