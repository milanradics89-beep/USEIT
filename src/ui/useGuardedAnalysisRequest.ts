import { useCallback, useRef } from 'react';
import { createIdempotencyKey } from '../core/intelligence/idempotencyKey';
import { createGuardedAnalysisAttempt, isSafeSameOperationRetry, rememberRetryableAttempt } from './analysisOutcomePolicy';

type AnalyzeOperation<TIntent> = (
  intent: TIntent,
  idempotencyKey: string,
  refinement: string | undefined,
  refinementTarget: string | undefined,
  retry: boolean,
  confirmedAdditional: boolean,
  operationId: string,
  sameOperationRetry: boolean,
  retryGuard: () => boolean,
) => Promise<void>;

type RequestGate = (
  start: (confirmedAdditional: boolean) => void,
  sameOperationRetry?: boolean,
) => void;

function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export type GuardedAnalysisRequests<TIntent> = {
  requestAnalysis: (
    intent: TIntent,
    idempotencyKey?: string,
    refinement?: string,
    refinementTarget?: string,
    retry?: boolean,
  ) => void;
  requestConfirmedFreshAnalysis: (
    intent: TIntent | undefined,
    refinement?: string,
    refinementTarget?: string,
  ) => void;
};

export function useGuardedAnalysisRequest<TIntent>(
  analyze: AnalyzeOperation<TIntent>,
  requestGate: RequestGate,
): GuardedAnalysisRequests<TIntent> {
  const analyzeRef = useRef(analyze);
  const retryOperationsRef = useRef(new Map<string, { operationId: string; startedAt: number }>());
  analyzeRef.current = analyze;

  const requestAnalysis = useCallback((
    intent: TIntent,
    suppliedKey?: string,
    refinement?: string,
    refinementTarget?: string,
    retryRequested = false,
  ) => {
    const now = monotonicNow();
    const previous = retryRequested && suppliedKey
      ? retryOperationsRef.current.get(suppliedKey)
      : undefined;
    const attempt = createGuardedAnalysisAttempt(
      suppliedKey,
      retryRequested,
      previous,
      now,
      createIdempotencyKey,
    );
    const startedAt = attempt.retryStartedAt ?? now;
    rememberRetryableAttempt(retryOperationsRef.current, attempt.idempotencyKey, attempt.operationId, startedAt);

    const retryGuard = () => !attempt.sameOperationRetry
      || (attempt.retryStartedAt !== null && isSafeSameOperationRetry(attempt.retryStartedAt, monotonicNow()));

    requestGate(
      (confirmedAdditional) => {
        void analyzeRef.current(
          intent,
          attempt.idempotencyKey,
          refinement,
          refinementTarget,
          attempt.retry,
          confirmedAdditional,
          attempt.operationId,
          attempt.sameOperationRetry,
          retryGuard,
        );
      },
      attempt.sameOperationRetry,
    );
  }, [requestGate]);

  const requestConfirmedFreshAnalysis = useCallback((
    intent: TIntent | undefined,
    refinement?: string,
    refinementTarget?: string,
  ) => {
    const idempotencyKey = createIdempotencyKey();
    const operationId = createIdempotencyKey();
    const startedAt = monotonicNow();
    rememberRetryableAttempt(retryOperationsRef.current, idempotencyKey, operationId, startedAt);
    void analyzeRef.current(
      intent,
      idempotencyKey,
      refinement,
      refinementTarget,
      false,
      true,
      operationId,
      false,
      () => true,
    );
  }, []);

  return { requestAnalysis, requestConfirmedFreshAnalysis };
}
