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

type RecordPendingResult = {
  operationId: string;
  snapshot: AnalysisOperationJournalSnapshot;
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

function parseJournal(raw: string): ParsedJournal | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const v2 = journalV2Schema.safeParse(parsed);
    if (v2.success) {
      const seen = new Set<string>();
      for (const operation of v2.data.operations) {
        if (seen.has(operation.operationId)) return null;
        seen.add(operation.operationId);
      }
      return { revision: v2.data.revision, operations: v2.data.operations, corrupt: false };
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

function createCorruptRecoveryRecord(timestamp: number): AnalysisOperationRecord {
  return {
    operationId: 'legacy-corrupt-recovery',
    status: 'pending',
    createdAt: timestamp,
    updatedAt: timestamp,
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

function findOperation(
  operations: AnalysisOperationRecord[],
  operationId: string,
): AnalysisOperationRecord | undefined {
  return operations.find((operation) => operation.operationId === operationId);
}

function isSafePendingRetry(
  existing: AnalysisOperationRecord | undefined,
  options: RecordPendingOptions,
): boolean {
  return existing?.status === 'pending' && options.sameOperationRetry;
}

function assertAdditionalOperationConfirmed(
  operations: AnalysisOperationRecord[],
  existing: AnalysisOperationRecord | undefined,
  corrupt: boolean,
  options: RecordPendingOptions,
): void {
  if (existing && !options.confirmedAdditional) {
    throw new AnalysisConfirmationRequiredError();
  }

  const otherUnresolved = operations.some((operation) =>
    operation.status === 'pending' && operation.operationId !== options.operationId
  );
  const currentPending = existing?.status === 'pending';
  if ((otherUnresolved || corrupt || currentPending) && !options.confirmedAdditional) {
    throw new AnalysisConfirmationRequiredError();
  }
}

function nextOperationId(
  requestedId: string,
  existing: AnalysisOperationRecord | undefined,
  revision: number,
): string {
  return existing ? requestedId + ':confirmed:' + String(revision + 1) : requestedId;
}

function assertOperationIdAvailable(
  operations: AnalysisOperationRecord[],
  operationId: string,
): void {
  if (operations.some((operation) => operation.operationId === operationId)) {
    throw new Error('Analysis operation identifier collision; analysis was not sent.');
  }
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

    const parsed = parseJournal(raw);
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
        await storage.withExclusive(async () => loadLatestInsideLock());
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

  async function recordPendingInsideLock(options: RecordPendingOptions): Promise<RecordPendingResult> {
    try {
      await loadLatestInsideLock();
    } catch (error) {
      corrupt = true;
      inMemoryUnknown = true;
      throw error;
    }

    const existing = findOperation(operations, options.operationId);
    if (isSafePendingRetry(existing, options)) {
      initialized = true;
      return { operationId: existing!.operationId, snapshot: snapshot() };
    }

    assertAdditionalOperationConfirmed(operations, existing, corrupt, options);
    const operationId = nextOperationId(options.operationId, existing, revision);
    assertOperationIdAvailable(operations, operationId);
    operations = [...operations, {
      operationId,
      status: 'pending',
      createdAt: now(),
      updatedAt: now(),
    }];
    inMemoryUnknown = false;

    try {
      await persistInsideLock();
    } catch (error) {
      corrupt = true;
      inMemoryUnknown = true;
      throw error instanceof Error ? error : new Error('Could not persist the analysis recovery record.');
    }

    initialized = true;
    return { operationId, snapshot: snapshot() };
  }

  async function recordPending(options: RecordPendingOptions): Promise<RecordPendingResult> {
    await ensureInitialized();
    return storage.withExclusive(() => recordPendingInsideLock(options));
  }

  async function resolveOperationInsideLock(operationId: string): Promise<AnalysisOperationJournalSnapshot> {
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

    const previousOperations = operations;
    operations = operations.map((operation) =>
      operation.operationId === operationId
        ? { ...operation, status: 'resolved', updatedAt: now() }
        : operation
    );
    try {
      await persistInsideLock();
    } catch (error) {
      operations = previousOperations;
      corrupt = true;
      inMemoryUnknown = true;
      throw error instanceof Error ? error : new Error('Could not clear the analysis recovery record.');
    }
    initialized = true;
    return snapshot();
  }

  async function markResolved(operationId: string): Promise<AnalysisOperationJournalSnapshot> {
    await ensureInitialized();
    return storage.withExclusive(() => resolveOperationInsideLock(operationId));
  }

  function markUnknownInMemory(): AnalysisOperationJournalSnapshot {
    inMemoryUnknown = true;
    return snapshot();
  }

  return { initialize, recordPending, markResolved, markUnknownInMemory, getSnapshot: snapshot };
}
