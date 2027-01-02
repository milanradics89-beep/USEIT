import { AnalysisConfirmationRequiredError } from '../core/intelligence/analysisOperationJournal';
import { SameOperationRetryWindowExpiredError } from '../core/intelligence/retryEligibility';

export type AnalysisRequestFlowOutcome =
  | 'completed'
  | 'completed-unresolved'
  | 'failed'
  | 'stale'
  | 'confirmation-required';

type FailureCallbacks = {
  isCurrent: () => boolean;
  onUnknownOutcome: (error: unknown) => void;
  onConfirmationRequired: (reason: 'unresolved-operation' | 'retry-window-expired') => void;
};

function handleFlowFailure(error: unknown, callbacks: FailureCallbacks): AnalysisRequestFlowOutcome {
  if (!callbacks.isCurrent()) return 'stale';
  if (error instanceof AnalysisConfirmationRequiredError) {
    callbacks.onConfirmationRequired('unresolved-operation');
    return 'confirmation-required';
  }
  if (error instanceof SameOperationRetryWindowExpiredError) {
    callbacks.onConfirmationRequired('retry-window-expired');
    return 'confirmation-required';
  }
  callbacks.onUnknownOutcome(error);
  return 'failed';
}

async function resolveStalePreDispatchIntent(
  operationId: string,
  shouldResolve: boolean,
  resolvePersistedOutcome: (operationId: string) => Promise<void>,
): Promise<void> {
  if (!shouldResolve) return;
  try {
    await resolvePersistedOutcome(operationId);
  } catch {
    // Preserve the pending record; a later launch will require confirmation.
  }
}

async function resolveSuccessfulOutcome(
  operationId: string,
  resolvePersistedOutcome: (operationId: string) => Promise<void>,
): Promise<boolean> {
  try {
    await resolvePersistedOutcome(operationId);
    return true;
  } catch {
    return false;
  }
}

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
  const failureCallbacks = { isCurrent, onUnknownOutcome, onConfirmationRequired };
  let operationId: string;
  try {
    operationId = await persistDispatchIntent();
  } catch (error) {
    return handleFlowFailure(error, failureCallbacks);
  }

  if (!isCurrent()) {
    await resolveStalePreDispatchIntent(operationId, resolvePreDispatchIntentOnStale, resolvePersistedOutcome);
    return 'stale';
  }

  let response: TResponse;
  try {
    response = await request();
  } catch (error) {
    return handleFlowFailure(error, failureCallbacks);
  }

  if (!isCurrent()) return 'stale';
  const resolved = await resolveSuccessfulOutcome(operationId, resolvePersistedOutcome);
  if (!isCurrent()) return 'stale';

  onSuccess(response);
  if (!resolved) onResolveFailure();
  return resolved ? 'completed' : 'completed-unresolved';
}
