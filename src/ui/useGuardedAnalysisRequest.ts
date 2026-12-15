import { useCallback, useRef } from 'react';
import { createIdempotencyKey } from '../core/intelligence/idempotencyKey';
import { resolveAnalysisRetryOperation, type AnalysisRetryOperationState } from './analysisOutcomePolicy';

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
  const retryOperationsRef = useRef(new Map<string, AnalysisRetryOperationState>());
  analyzeRef.current = analyze;

  return useCallback((
    intent: TIntent,
    suppliedKey?: string,
    refinement?: string,
    refinementTarget?: string,
    retry = false,
  ) => {
    const idempotencyKey = suppliedKey ?? createIdempotencyKey();
    const { operationId, sameOperationRetry } = resolveAnalysisRetryOperation(
      retryOperationsRef.current,
      idempotencyKey,
      retry,
      monotonicNow(),
      createIdempotencyKey,
    );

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
