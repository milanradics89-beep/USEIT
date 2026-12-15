import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { UseitApiError, UseitApiProvider, analyzeForConsumer } from '../core/intelligence/apiClient';
import type { ConsumerIntent, ConsumerAnalysis } from '../core/intelligence/apiClient';
import { executeAnalysisRequestFlow } from './analysisRequestFlow';
import { requestFailureKind } from './requestFailure';
import { useAnalysisOutcomeGate } from './analysisOutcomeGate';
import { useGuardedAnalysisRequest } from './useGuardedAnalysisRequest';
import type { ScreenNotice } from './screenNotice';

const API_URL = process.env.EXPO_PUBLIC_USEIT_API_URL || '';

function analysisFailureTitle(error: unknown, kind: ReturnType<typeof requestFailureKind>): string {
  if (kind === 'offline') return 'No connection';
  if (error instanceof Error && error.name === 'AbortError') return 'Analysis took too long';
  if (error instanceof UseitApiError && error.status === 503) return 'Analysis is temporarily unavailable';
  return 'Could not finish the analysis';
}

function analysisFailureNotice(error: unknown, onAction: () => void): ScreenNotice {
  if (error instanceof UseitApiError && error.status === 409) {
    return {
      kind: 'error',
      title: 'Analysis cannot be recovered',
      description: 'USEIT cannot safely repeat that request. You can choose a mode to explicitly start a new analysis.',
    };
  }
  const kind = requestFailureKind(error);
  return {
    kind,
    title: analysisFailureTitle(error, kind),
    description: kind === 'offline'
      ? 'Check your internet connection, then retry the analysis.'
      : 'USEIT could not finish the analysis. Your photo is still here.',
    actionLabel: 'TRY AGAIN',
    actionAccessibilityHint: 'Retries image analysis for the selected photo.',
    onAction,
  };
}

type CreateAnalysisRequestOptions = {
  photo: string | null;
  analysisControllerRef: RefObject<AbortController | null>;
  analysisRequestIdRef: RefObject<number>;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: ScreenNotice | null) => void;
  persistDispatchIntent: (operationId: string, confirmedAdditional: boolean, sameOperationRetry: boolean) => Promise<string>;
  markOutcomeUnknown: () => void;
  markOutcomeResolved: (operationId: string) => Promise<void>;
  requestConfirmation: (start: () => void) => void;
  requestSameOperationRetry: (
    intent: ConsumerIntent | undefined,
    idempotencyKey: string,
    refinement: string | undefined,
    refinementTarget: string | undefined,
  ) => void;
  onComplete: (result: ConsumerAnalysis, intent?: ConsumerIntent) => void;
};

function createAnalysisRequest(options: CreateAnalysisRequestOptions) {
  const {
    photo,
    analysisControllerRef,
    analysisRequestIdRef,
    setBusy,
    setNotice,
    persistDispatchIntent,
    markOutcomeUnknown,
    markOutcomeResolved,
    requestConfirmation,
    requestSameOperationRetry,
    onComplete,
  } = options;

  async function analyze(
    intent: ConsumerIntent | undefined,
    idempotencyKey: string,
    refinement: string | undefined,
    refinementTarget: string | undefined,
    retry: boolean,
    confirmedAdditional: boolean,
    operationId: string,
    sameOperationRetry: boolean,
  ) {
    if (analysisControllerRef.current) return;
    if (!API_URL) {
      setNotice({
        kind: 'error',
        title: 'USEIT is not connected',
        description: 'Photo analysis is unavailable in this version. Your photo has not been sent.',
      });
      return;
    }
    if (!photo) return;

    const controller = new AbortController();
    const requestId = ++analysisRequestIdRef.current;
    const isCurrent = () => !controller.signal.aborted && requestId === analysisRequestIdRef.current;
    analysisControllerRef.current = controller;
    setBusy(true);
    setNotice(null);

    try {
      await executeAnalysisRequestFlow({
        isCurrent,
        persistDispatchIntent: () => persistDispatchIntent(operationId, confirmedAdditional, sameOperationRetry),
        request: () => analyzeForConsumer(
          new UseitApiProvider(API_URL),
          photo,
          intent,
          { signal: controller.signal, idempotencyKey, actionable: true, refinement, refinementTarget, locale: 'en-HU', retry }
        ),
        resolvePersistedOutcome: markOutcomeResolved,
        onSuccess: (response) => onComplete(response, intent),
        onConfirmationRequired: () => requestConfirmation(() => {
          void analyze(intent, idempotencyKey, refinement, refinementTarget, retry, true, operationId, sameOperationRetry);
        }),
        onUnknownOutcome: (error) => {
          markOutcomeUnknown();
          setNotice(analysisFailureNotice(error, () => {
            requestSameOperationRetry(intent, idempotencyKey, refinement, refinementTarget);
          }));
        },
        onResolveFailure: () => setNotice({
          kind: 'error',
          title: 'Result received; recovery state could not be cleared',
          description: 'Your result is available. USEIT will ask for confirmation before another fresh analysis.',
        }),
      });
    } finally {
      if (requestId === analysisRequestIdRef.current) {
        analysisControllerRef.current = null;
        setBusy(false);
      }
    }
  }

  return analyze;
}

export function useHomeAnalysisFlow(options: {
  photo: string | null;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: ScreenNotice | null) => void;
  onComplete: (result: ConsumerAnalysis, intent?: ConsumerIntent) => void;
}) {
  const { photo, setBusy, setNotice, onComplete } = options;
  const outcomeGate = useAnalysisOutcomeGate();
  const analysisControllerRef = useRef<AbortController | null>(null);
  const analysisRequestIdRef = useRef(0);

  useEffect(() => () => {
    analysisRequestIdRef.current += 1;
    if (analysisControllerRef.current) outcomeGate.markOutcomeUnknown();
    analysisControllerRef.current?.abort();
    analysisControllerRef.current = null;
  }, [outcomeGate.markOutcomeUnknown]);

  function cancelAnalysis() {
    analysisRequestIdRef.current += 1;
    if (analysisControllerRef.current) {
      outcomeGate.markOutcomeUnknown();
      setNotice({
        kind: 'error',
        title: 'Stopped waiting for analysis',
        description: 'This stops waiting on your device. The AI service may continue processing a request it already accepted.',
      });
    }
    analysisControllerRef.current?.abort();
    analysisControllerRef.current = null;
    setBusy(false);
  }

  const guardedAnalysisRetryRef = useRef<(
    intent: ConsumerIntent | undefined,
    idempotencyKey: string,
    refinement: string | undefined,
    refinementTarget: string | undefined,
  ) => void>(() => {});

  const analyze = createAnalysisRequest({
    photo,
    analysisControllerRef,
    analysisRequestIdRef,
    setBusy,
    setNotice,
    persistDispatchIntent: outcomeGate.persistDispatchIntent,
    markOutcomeUnknown: outcomeGate.markOutcomeUnknown,
    markOutcomeResolved: outcomeGate.markOutcomeResolved,
    requestConfirmation: outcomeGate.requireConfirmation,
    requestSameOperationRetry: (intent, key, refinement, target) =>
      guardedAnalysisRetryRef.current(intent, key, refinement, target),
    onComplete,
  });

  const requestAnalysis = useGuardedAnalysisRequest(analyze, outcomeGate.requestAnalysis);
  guardedAnalysisRetryRef.current = (intent, key, refinement, target) =>
    requestAnalysis(intent, key, refinement, target, true);

  return {
    outcomeGate,
    analysisRequestIdRef,
    cancelAnalysis,
    requestAnalysis,
  };
}
