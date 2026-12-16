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
  request,
  resolvePersistedOutcome,
  onSuccess,
  onUnknownOutcome,
  onResolveFailure,
  onConfirmationRequired,
}: {
  isCurrent: () => boolean;
  persistDispatchIntent: () => Promise<string>;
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
    // The durable intent exists, but request() has not started yet. This
    // operation is known not to have reached the provider, so clear only its
    // own journal entry. If the local write fails, leave it pending fail-closed.
    try {
      await resolvePersistedOutcome(operationId);
    } catch {
      // Preserve the pending record; a later launch will require confirmation.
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
