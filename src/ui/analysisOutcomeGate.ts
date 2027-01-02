import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getAnalysisOutcomeUnknown,
  initializeAnalysisOutcomeJournal,
  markAnalysisOutcomeUnknown,
  persistAnalysisOperationResolved,
  persistAnalysisOperationStart,
} from './analysisOutcomeStore';
import { requiresFreshAnalysisConfirmation } from './analysisOutcomePolicy';

export function useAnalysisOutcomeGate() {
  const [confirmationVisible, setConfirmationVisible] = useState(false);
  const [journalReady, setJournalReady] = useState(false);
  const [journalError, setJournalError] = useState(false);
  const [outcomeUnknown, setOutcomeUnknown] = useState(true);
  const pendingStartRef = useRef<(() => void) | null>(null);

  const reloadJournal = useCallback(async () => {
    setJournalReady(false);
    setJournalError(false);
    try {
      const state = await initializeAnalysisOutcomeJournal();
      setOutcomeUnknown(state.outcomeUnknown);
      setJournalReady(state.ready);
    } catch {
      setJournalError(true);
      setJournalReady(false);
    }
  }, []);

  useEffect(() => {
    void reloadJournal();
  }, [reloadJournal]);

  const markOutcomeUnknown = useCallback(() => {
    markAnalysisOutcomeUnknown();
    setOutcomeUnknown(true);
  }, []);

  const persistDispatchIntent = useCallback(async (
    operationId: string,
    confirmedAdditional: boolean,
    sameOperationRetry: boolean,
  ) => {
    const result = await persistAnalysisOperationStart(operationId, confirmedAdditional, sameOperationRetry);
    setOutcomeUnknown(result.snapshot.outcomeUnknown);
    return result.operationId;
  }, []);

  const markOutcomeResolved = useCallback(async (operationId: string) => {
    const result = await persistAnalysisOperationResolved(operationId);
    setOutcomeUnknown(result.outcomeUnknown);
  }, []);

  const requireConfirmation = useCallback((start: () => void) => {
    pendingStartRef.current = start;
    setConfirmationVisible(true);
  }, []);

  const requestAnalysis = useCallback((start: (confirmedAdditional: boolean) => void, sameOperationRetry = false) => {
    if (!journalReady || journalError) return;
    if (requiresFreshAnalysisConfirmation(outcomeUnknown || getAnalysisOutcomeUnknown(), sameOperationRetry)) {
      requireConfirmation(() => start(true));
      return;
    }
    start(false);
  }, [journalReady, journalError, outcomeUnknown, requireConfirmation]);

  const cancelNewAnalysis = useCallback(() => {
    pendingStartRef.current = null;
    setConfirmationVisible(false);
  }, []);

  const confirmNewAnalysis = useCallback(() => {
    const start = pendingStartRef.current;
    pendingStartRef.current = null;
    setConfirmationVisible(false);
    start?.();
  }, []);

  return {
    ready: journalReady,
    journalError,
    reloadJournal,
    persistDispatchIntent,
    markOutcomeUnknown,
    markOutcomeResolved,
    requestAnalysis,
    requireConfirmation,
    confirmationVisible,
    cancelNewAnalysis,
    confirmNewAnalysis,
  };
}
