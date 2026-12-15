import { useCallback, useRef } from 'react';
import { Alert } from 'react-native';

export function requiresFreshAnalysisConfirmation(
  outcomeUnknown: boolean,
  sameOperationRetry: boolean,
): boolean {
  return outcomeUnknown && !sameOperationRetry;
}

export function useAnalysisOutcomeGate() {
  const outcomeUnknownRef = useRef(false);

  const markOutcomeUnknown = useCallback(() => {
    outcomeUnknownRef.current = true;
  }, []);

  const markOutcomeResolved = useCallback(() => {
    outcomeUnknownRef.current = false;
  }, []);

  const requestAnalysis = useCallback((start: () => void, sameOperationRetry = false) => {
    if (!requiresFreshAnalysisConfirmation(outcomeUnknownRef.current, sameOperationRetry)) {
      start();
      return;
    }

    Alert.alert(
      'Previous analysis may still be running',
      'Stopping the wait on this device does not stop work already accepted by the AI service. Starting another analysis could incur an additional charge.',
      [
        { text: 'NOT NOW', style: 'cancel' },
        {
          text: 'START NEW ANALYSIS',
          style: 'destructive',
          onPress: () => {
            markOutcomeResolved();
            start();
          },
        },
      ],
    );
  }, [markOutcomeResolved]);

  return { markOutcomeUnknown, markOutcomeResolved, requestAnalysis };
}
