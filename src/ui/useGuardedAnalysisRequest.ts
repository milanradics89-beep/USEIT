import { useCallback, useRef } from 'react';
import { createIdempotencyKey } from '../core/intelligence/idempotencyKey';

type AnalyzeOperation<TIntent> = (
  intent: TIntent,
  idempotencyKey?: string,
  refinement?: string,
  refinementTarget?: string,
  retry?: boolean,
) => Promise<void>;

type RequestGate = (start: () => void, sameOperationRetry?: boolean) => void;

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
  analyzeRef.current = analyze;

  return useCallback((
    intent: TIntent,
    idempotencyKey?: string,
    refinement?: string,
    refinementTarget?: string,
    retry = false,
  ) => {
    const key = idempotencyKey ?? createIdempotencyKey();
    requestGate(
      () => { void analyzeRef.current(intent, key, refinement, refinementTarget, retry); },
      retry,
    );
  }, [requestGate]);
}
