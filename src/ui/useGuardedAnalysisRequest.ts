import { useCallback, useRef } from 'react';
import { createIdempotencyKey } from '../core/intelligence/idempotencyKey';
import { createGuardedAnalysisAttempt, isSafeSameOperationRetry } from './analysisOutcomePolicy';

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

export function useGuardedAnalysisRequest<TIntent>(
  analyze: AnalyzeOperation<TIntent>,
  requestGate: RequestGate,
): (
  intent: TIntent,
  idempotencyKey?: string,
  refinement?: string,
  refinementTarget?: string,
  retry?: boolean,
) => void {
  const analyzeRef = useRef(analyze);
  const retryOperationsRef = useRef(new Map<string, { operationId: string; startedAt: number }>());
  analyzeRef.current = analyze;

  return useCallback((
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
    retryOperationsRef.current.set(attempt.idempotencyKey, {
      operationId: attempt.operationId,
      startedAt,
    });
    if (retryOperationsRef.current.size > 50) {
      const oldest = retryOperationsRef.current.keys().next().value;
      if (oldest) retryOperationsRef.current.delete(oldest);
    }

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
}
