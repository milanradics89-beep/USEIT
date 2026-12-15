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

export async function persistAnalysisOperationStart(): Promise<void> {
  await journal.recordPending();
}

export async function persistAnalysisOperationResolved(): Promise<void> {
  await journal.markResolved();
}
