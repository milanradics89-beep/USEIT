import { z } from 'zod';

type AnalysisOperationStatus = 'pending' | 'resolved';

type AnalysisOperationRecord = {
  operationId: string;
  status: AnalysisOperationStatus;
  createdAt: number;
  updatedAt: number;
};

type AnalysisOperationJournalSnapshot = {
  ready: boolean;
  outcomeUnknown: boolean;
  unresolvedOperationCount: number;
  revision: number;
  corrupt: boolean;
};

export type AnalysisOperationJournalStorage = {
  read(): Promise<string | null>;
  write(contents: string): Promise<void>;
  withExclusive<T>(operation: () => Promise<T>): Promise<T>;
};

type RecordPendingOptions = {
  operationId: string;
  confirmedAdditional: boolean;
  sameOperationRetry: boolean;
};

export class AnalysisConfirmationRequiredError extends Error {
  constructor() {
    super('Another analysis may still be running. Confirmation is required before dispatch.');
    this.name = 'AnalysisConfirmationRequiredError';
  }
}

const operationSchema = z.object({
  operationId: z.string().min(1).max(160),
  status: z.enum(['pending', 'resolved']),
  createdAt: z.number().finite().nonnegative(),
  updatedAt: z.number().finite().nonnegative(),
}).strict();

const journalV2Schema = z.object({
  version: z.literal(2),
  revision: z.number().int().safe().nonnegative(),
  operations: z.array(operationSchema).max(500),
}).strict();

const journalV1Schema = z.object({
  version: z.literal(1),
  revision: z.number().int().safe().nonnegative(),
  status: z.enum(['pending', 'resolved']),
  updatedAt: z.number().finite().nonnegative(),
}).strict();

type ParsedJournal = {
  revision: number;
  operations: AnalysisOperationRecord[];
  corrupt: boolean;
};

function parseJournal(raw: string, now: number): ParsedJournal | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const v2 = journalV2Schema.safeParse(parsed);
    if (v2.success) {
      const seen = new Set<string>();
      for (const operation of v2.data.operations) {
        if (seen.has(operation.operationId)) return null;
        seen.add(operation.operationId);
      }
      return {
        revision: v2.data.revision,
        operations: v2.data.operations,
        corrupt: false,
      };
    }

    const v1 = journalV1Schema.safeParse(parsed);
    if (v1.success) {
      const operations: AnalysisOperationRecord[] = v1.data.status === 'pending'
        ? [{
            operationId: 'legacy-v1-' + String(v1.data.revision),
            status: 'pending',
            createdAt: v1.data.updatedAt,
            updatedAt: v1.data.updatedAt,
          }]
        : [];
      return { revision: v1.data.revision, operations, corrupt: false };
    }
    return null;
  } catch {
    return null;
  }
}

function createCorruptRecoveryRecord(now: number): AnalysisOperationRecord {
  return {
    operationId: 'legacy-corrupt-recovery',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
  };
}

function pruneResolvedOperations(
  operations: AnalysisOperationRecord[],
  now: number,
): AnalysisOperationRecord[] {
  const pending = operations.filter((operation) => operation.status === 'pending');
  const resolved = operations
    .filter((operation) => operation.status === 'resolved' && now - operation.updatedAt <= 90 * 24 * 60 * 60 * 1000)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 80);
  return [...pending, ...resolved].sort((a, b) => a.createdAt - b.createdAt);
}

export function createAnalysisOperationJournal(
  storage: AnalysisOperationJournalStorage,
  now: () => number = Date.now,
) {
  let initialized = false;
  let initializing: Promise<AnalysisOperationJournalSnapshot> | null = null;
  let operations: AnalysisOperationRecord[] = [];
  let revision = 0;
  let corrupt = false;
  let inMemoryUnknown = false;

  function snapshot(): AnalysisOperationJournalSnapshot {
    const unresolvedOperationCount = operations.filter((operation) => operation.status === 'pending').length;
    return {
      ready: initialized,
      outcomeUnknown: corrupt || inMemoryUnknown || unresolvedOperationCount > 0,
      unresolvedOperationCount,
      revision,
      corrupt,
    };
  }

  async function loadLatestInsideLock(): Promise<void> {
    const raw = await storage.read();
    const timestamp = now();

    if (raw === null) {
      operations = [];
      revision = 0;
      corrupt = false;
      return;
    }

    const parsed = parseJournal(raw, timestamp);
    if (!parsed) {
      operations = [createCorruptRecoveryRecord(timestamp)];
      revision = 0;
      corrupt = true;
      return;
    }

    operations = parsed.operations;
    revision = parsed.revision;
    corrupt = parsed.corrupt;
  }

  async function persistInsideLock(): Promise<void> {
    const timestamp = now();
    const nextRevision = revision + 1;
    const next = {
      version: 2 as const,
      revision: nextRevision,
      operations: pruneResolvedOperations(operations, timestamp),
    };
    if (next.operations.length > 500) {
      throw new Error('Analysis recovery journal is full; analysis remains blocked.');
    }
    await storage.write(JSON.stringify(next));
    operations = next.operations;
    revision = nextRevision;
    corrupt = false;
    inMemoryUnknown = false;
  }

  async function initialize(): Promise<AnalysisOperationJournalSnapshot> {
    if (initialized) return snapshot();
    if (initializing) return initializing;

    initializing = (async () => {
      try {
        await storage.withExclusive(async () => {
          await loadLatestInsideLock();
        });
        initialized = true;
        return snapshot();
      } catch (error) {
        initialized = false;
        corrupt = true;
        inMemoryUnknown = true;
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

  function hasOtherUnresolvedOperation(operationId: string): boolean {
    return operations.some((operation) =>
      operation.status === 'pending' && operation.operationId !== operationId
    );
  }

  function requiresAdditionalConfirmation(
    options: RecordPendingOptions,
    existing: AnalysisOperationRecord | undefined,
  ): boolean {
    return (hasOtherUnresolvedOperation(options.operationId) || corrupt || existing !== undefined)
      && !options.confirmedAdditional;
  }

  function nextOperationId(options: RecordPendingOptions, existing: AnalysisOperationRecord | undefined): string {
    return existing ? options.operationId + ':confirmed:' + String(revision + 1) : options.operationId;
  }

  async function persistOperations(nextOperations: AnalysisOperationRecord[], failureMessage: string): Promise<void> {
    const previousOperations = operations;
    operations = nextOperations;
    inMemoryUnknown = false;
    try {
      await persistInsideLock();
    } catch (error) {
      operations = previousOperations;
      corrupt = true;
      inMemoryUnknown = true;
      throw error instanceof Error ? error : new Error(failureMessage);
    }
  }

  async function recordPendingInsideLock(options: RecordPendingOptions): Promise<{ operationId: string; snapshot: AnalysisOperationJournalSnapshot }> {
    try {
      await loadLatestInsideLock();
    } catch (error) {
      corrupt = true;
      inMemoryUnknown = true;
      throw error;
    }

    const existing = operations.find((operation) => operation.operationId === options.operationId);
    if (
      existing?.status === 'pending'
      && options.sameOperationRetry
      && !hasOtherUnresolvedOperation(options.operationId)
      && !corrupt
    ) {
      return { operationId: existing.operationId, snapshot: snapshot() };
    }
    if (requiresAdditionalConfirmation(options, existing)) {
      throw new AnalysisConfirmationRequiredError();
    }

    const operationId = nextOperationId(options, existing);
    if (operations.some((operation) => operation.operationId === operationId)) {
      throw new Error('Analysis operation identifier collision; analysis was not sent.');
    }

    const timestamp = now();
    await persistOperations([
      ...operations,
      { operationId, status: 'pending', createdAt: timestamp, updatedAt: timestamp },
    ], 'Could not persist the analysis recovery record.');
    initialized = true;
    return { operationId, snapshot: snapshot() };
  }

  async function recordPending(options: RecordPendingOptions): Promise<{ operationId: string; snapshot: AnalysisOperationJournalSnapshot }> {
    await ensureInitialized();
    return storage.withExclusive(() => recordPendingInsideLock(options));
  }

  async function markResolved(operationId: string): Promise<AnalysisOperationJournalSnapshot> {
    await ensureInitialized();
    return storage.withExclusive(async () => {
      try {
        await loadLatestInsideLock();
      } catch (error) {
        corrupt = true;
        inMemoryUnknown = true;
        throw error;
      }

      const index = operations.findIndex((operation) => operation.operationId === operationId);
      if (index < 0) {
        corrupt = true;
        inMemoryUnknown = true;
        throw new Error('Could not locate the analysis operation to resolve; recovery state is preserved.');
      }
      if (operations[index].status === 'resolved') return snapshot();

      const nextOperations: AnalysisOperationRecord[] = operations.map((operation) =>
        operation.operationId === operationId
          ? { ...operation, status: 'resolved', updatedAt: now() }
          : operation
      );
      await persistOperations(nextOperations, 'Could not clear the analysis recovery record.');
      initialized = true;
      return snapshot();
    });
  }

  function markUnknownInMemory(): AnalysisOperationJournalSnapshot {
    inMemoryUnknown = true;
    return snapshot();
  }

  return { initialize, recordPending, markResolved, markUnknownInMemory, getSnapshot: snapshot };
}
