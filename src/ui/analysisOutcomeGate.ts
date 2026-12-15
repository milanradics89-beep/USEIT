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

  const persistDispatchIntent = useCallback(async () => {
    await persistAnalysisOperationStart();
    setOutcomeUnknown(true);
  }, []);

  const markOutcomeResolved = useCallback(async () => {
    await persistAnalysisOperationResolved();
    setOutcomeUnknown(false);
  }, []);

  const requestAnalysis = useCallback((start: () => void, sameOperationRetry = false) => {
    if (!journalReady || journalError) return;
    if (!requiresFreshAnalysisConfirmation(outcomeUnknown || getAnalysisOutcomeUnknown(), sameOperationRetry)) {
      start();
      return;
    }
    pendingStartRef.current = start;
    setConfirmationVisible(true);
  }, [journalReady, journalError, outcomeUnknown]);

  const cancelNewAnalysis = useCallback(() => {
    pendingStartRef.current = null;
    setConfirmationVisible(false);
  }, []);

  const confirmNewAnalysis = useCallback(() => {
    const start = pendingStartRef.current;
    pendingStartRef.current = null;
    setConfirmationVisible(false);
    if (!start) return;
    // Keep the durable unknown marker until the new operation succeeds.
    start();
  }, []);

  return {
    ready: journalReady,
    journalError,
    reloadJournal,
    persistDispatchIntent,
    markOutcomeUnknown,
    markOutcomeResolved,
    requestAnalysis,
    confirmationVisible,
    cancelNewAnalysis,
    confirmNewAnalysis,
  };
}
