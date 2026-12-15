import { useCallback, useRef, useState } from 'react';
import { getAnalysisOutcomeUnknown, setAnalysisOutcomeUnknown } from './analysisOutcomeStore';
import { requiresFreshAnalysisConfirmation } from './analysisOutcomePolicy';

export function useAnalysisOutcomeGate() {
  const [confirmationVisible, setConfirmationVisible] = useState(false);
  const pendingStartRef = useRef<(() => void) | null>(null);

  const markOutcomeUnknown = useCallback(() => {
    setAnalysisOutcomeUnknown(true);
  }, []);

  const markOutcomeResolved = useCallback(() => {
    setAnalysisOutcomeUnknown(false);
  }, []);

  const requestAnalysis = useCallback((start: () => void, sameOperationRetry = false) => {
    if (!requiresFreshAnalysisConfirmation(getAnalysisOutcomeUnknown(), sameOperationRetry)) {
      start();
      return;
    }
    pendingStartRef.current = start;
    setConfirmationVisible(true);
  }, []);

  const cancelNewAnalysis = useCallback(() => {
    pendingStartRef.current = null;
    setConfirmationVisible(false);
  }, []);

  const confirmNewAnalysis = useCallback(() => {
    const start = pendingStartRef.current;
    pendingStartRef.current = null;
    setConfirmationVisible(false);
    if (!start) return;
    // Keep the previous uncertainty until the new request itself completes.
    // A preflight failure or another abort must not silently clear the marker.
    start();
  }, []);

  return {
    markOutcomeUnknown,
    markOutcomeResolved,
    requestAnalysis,
    confirmationVisible,
    cancelNewAnalysis,
    confirmNewAnalysis,
  };
}
