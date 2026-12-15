import { createAnalysisOperationJournal } from '../core/intelligence/analysisOperationJournal';
import { analysisOperationJournalStorage } from './analysisOperationJournalStorage';

const journal = createAnalysisOperationJournal(analysisOperationJournalStorage);

export function initializeAnalysisOutcomeJournal() {
  return journal.initialize();
}

export function getAnalysisOutcomeUnknown(): boolean {
  return journal.getSnapshot().outcomeUnknown;
}

export function markAnalysisOutcomeUnknown(): void {
  journal.markUnknownInMemory();
}

export async function persistAnalysisOperationStart(
  operationId: string,
  confirmedAdditional: boolean,
  sameOperationRetry: boolean,
) {
  return journal.recordPending({ operationId, confirmedAdditional, sameOperationRetry });
}

export async function persistAnalysisOperationResolved(operationId: string) {
  return journal.markResolved(operationId);
}
