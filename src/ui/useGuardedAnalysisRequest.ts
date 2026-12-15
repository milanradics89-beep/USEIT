import { useCallback, useRef } from 'react';
import { createIdempotencyKey } from '../core/intelligence/idempotencyKey';
import { isSafeSameOperationRetry } from './analysisOutcomePolicy';

type AnalyzeOperation<TIntent> = (
  intent: TIntent,
  idempotencyKey: string,
  refinement: string | undefined,
  refinementTarget: string | undefined,
  retry: boolean,
  confirmedAdditional: boolean,
  operationId: string,
  sameOperationRetry: boolean,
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
    retry = false,
  ) => {
    const idempotencyKey = suppliedKey ?? createIdempotencyKey();
    const now = monotonicNow();
    const previous = retry ? retryOperationsRef.current.get(idempotencyKey) : undefined;
    const sameOperationRetry = Boolean(previous && isSafeSameOperationRetry(previous.startedAt, now));
    const operationId = sameOperationRetry ? previous!.operationId : createIdempotencyKey();

    retryOperationsRef.current.set(idempotencyKey, { operationId, startedAt: sameOperationRetry ? previous!.startedAt : now });
    if (retryOperationsRef.current.size > 50) {
      const oldest = retryOperationsRef.current.keys().next().value;
      if (oldest) retryOperationsRef.current.delete(oldest);
    }

    requestGate(
      (confirmedAdditional) => {
        void analyzeRef.current(
          intent,
          idempotencyKey,
          refinement,
          refinementTarget,
          retry,
          confirmedAdditional,
          operationId,
          sameOperationRetry,
        );
      },
      sameOperationRetry,
    );
  }, [requestGate]);
}
