export type AnalysisOperationJournalRecord = {
  version: 1;
  revision: number;
  status: 'pending' | 'resolved';
  updatedAt: number;
};

export type AnalysisOperationJournalSnapshot = {
  ready: boolean;
  outcomeUnknown: boolean;
  revision: number;
  corrupt: boolean;
};

export type AnalysisOperationJournalStorage = {
  read(): Promise<string | null>;
  write(contents: string): Promise<void>;
};

function parseRecord(raw: string): AnalysisOperationJournalRecord | null {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object') return null;
    const record = value as Record<string, unknown>;
    if (record.version !== 1) return null;
    if (!Number.isSafeInteger(record.revision) || (record.revision as number) < 1) return null;
    if (record.status !== 'pending' && record.status !== 'resolved') return null;
    if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt) || record.updatedAt <= 0) return null;
    return {
      version: 1,
      revision: record.revision as number,
      status: record.status,
      updatedAt: record.updatedAt,
    };
  } catch {
    return null;
  }
}

export function createAnalysisOperationJournal(
  storage: AnalysisOperationJournalStorage,
  now: () => number = Date.now,
) {
  let initialized = false;
  let initializing: Promise<AnalysisOperationJournalSnapshot> | null = null;
  let outcomeUnknown = true;
  let revision = 0;
  let corrupt = false;

  function snapshot(): AnalysisOperationJournalSnapshot {
    return { ready: initialized, outcomeUnknown, revision, corrupt };
  }

  async function initialize(): Promise<AnalysisOperationJournalSnapshot> {
    if (initialized) return snapshot();
    if (initializing) return initializing;

    initializing = (async () => {
      try {
        const raw = await storage.read();
        if (raw === null) {
          revision = 0;
          outcomeUnknown = false;
          corrupt = false;
        } else {
          const record = parseRecord(raw);
          if (!record) {
            // Invalid or interrupted journal writes fail closed.
            revision = 0;
            outcomeUnknown = true;
            corrupt = true;
          } else {
            revision = record.revision;
            outcomeUnknown = record.status === 'pending';
            corrupt = false;
          }
        }
        initialized = true;
        return snapshot();
      } catch (error) {
        initialized = false;
        outcomeUnknown = true;
        throw error instanceof Error ? error : new Error('Analysis recovery storage is unavailable.');
      } finally {
        initializing = null;
      }
    })();

    return initializing;
  }

  async function ensureInitialized(): Promise<void> {
    if (!initialized) await initialize();
    if (!initialized) throw new Error('Analysis recovery storage is not ready.');
  }

  async function recordPending(): Promise<AnalysisOperationJournalSnapshot> {
    await ensureInitialized();
    const next: AnalysisOperationJournalRecord = {
      version: 1,
      revision: revision + 1,
      status: 'pending',
      updatedAt: now(),
    };
    // Mark unknown before touching storage so failures cannot fail open.
    outcomeUnknown = true;
    try {
      await storage.write(JSON.stringify(next));
      revision = next.revision;
      corrupt = false;
      return snapshot();
    } catch (error) {
      corrupt = true;
      throw error instanceof Error ? error : new Error('Could not persist the analysis recovery record.');
    }
  }

  async function markResolved(): Promise<AnalysisOperationJournalSnapshot> {
    await ensureInitialized();
    const next: AnalysisOperationJournalRecord = {
      version: 1,
      revision: revision + 1,
      status: 'resolved',
      updatedAt: now(),
    };
    try {
      await storage.write(JSON.stringify(next));
      revision = next.revision;
      outcomeUnknown = false;
      corrupt = false;
      return snapshot();
    } catch (error) {
      // Keep the pending state if clearing the tombstone fails.
      outcomeUnknown = true;
      corrupt = true;
      throw error instanceof Error ? error : new Error('Could not clear the analysis recovery record.');
    }
  }

  function markUnknownInMemory(): AnalysisOperationJournalSnapshot {
    outcomeUnknown = true;
    return snapshot();
  }

  return { initialize, recordPending, markResolved, markUnknownInMemory, getSnapshot: snapshot };
}
