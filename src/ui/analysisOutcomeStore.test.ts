import { describe, expect, it } from 'vitest';
import {
  AnalysisConfirmationRequiredError,
  createAnalysisOperationJournal,
  type AnalysisOperationJournalStorage,
} from '../core/intelligence/analysisOperationJournal';

function createMemoryStorage(initial: string | null = null) {
  let value = initial;
  let failRead = false;
  let failWrite = false;
  let tail: Promise<void> = Promise.resolve();

  const storage: AnalysisOperationJournalStorage = {
    async read() {
      if (failRead) throw new Error('read unavailable');
      return value;
    },
    async write(contents) {
      if (failWrite) throw new Error('write unavailable');
      value = contents;
    },
    async withExclusive<T>(operation: () => Promise<T>): Promise<T> {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    },
  };

  return {
    storage,
    get value() { return value; },
    setFailRead(next: boolean) { failRead = next; },
    setFailWrite(next: boolean) { failWrite = next; },
  };
}

describe('durable analysis operation journal', () => {
  it('starts clear when no previous operation exists', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 1000);
    const snapshot = await journal.initialize();
    expect(snapshot).toMatchObject({ ready: true, outcomeUnknown: false, unresolvedOperationCount: 0, revision: 0 });
  });

  it('persists pending state and restores every unresolved operation in a new app process', async () => {
    const memory = createMemoryStorage();
    const firstProcess = createAnalysisOperationJournal(memory.storage, () => 2000);
    await firstProcess.initialize();
    await firstProcess.recordPending({ operationId: 'operation-1', confirmedAdditional: false, sameOperationRetry: false });
    await firstProcess.recordPending({ operationId: 'operation-2', confirmedAdditional: true, sameOperationRetry: false });

    const secondProcess = createAnalysisOperationJournal(memory.storage, () => 3000);
    const restored = await secondProcess.initialize();
    expect(restored).toMatchObject({ ready: true, outcomeUnknown: true, unresolvedOperationCount: 2, revision: 2 });
  });

  it('resolving a new request does not clear an earlier cancelled operation', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 2000);
    await journal.initialize();
    await journal.recordPending({ operationId: 'cancelled-earlier', confirmedAdditional: false, sameOperationRetry: false });
    await journal.recordPending({ operationId: 'confirmed-new', confirmedAdditional: true, sameOperationRetry: false });

    const result = await journal.markResolved('confirmed-new');
    expect(result).toMatchObject({ outcomeUnknown: true, unresolvedOperationCount: 1 });
  });

  it('allows the same operation retry without creating another journal entry', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 2000);
    await journal.initialize();
    await journal.recordPending({ operationId: 'same-operation', confirmedAdditional: false, sameOperationRetry: false });
    const retried = await journal.recordPending({ operationId: 'same-operation', confirmedAdditional: false, sameOperationRetry: true });
    expect(retried.snapshot).toMatchObject({ unresolvedOperationCount: 1, revision: 1 });
  });

  it('requires informed confirmation before another unresolved operation is persisted', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 2000);
    await journal.initialize();
    await journal.recordPending({ operationId: 'one', confirmedAdditional: false, sameOperationRetry: false });
    await expect(journal.recordPending({ operationId: 'two', confirmedAdditional: false, sameOperationRetry: false }))
      .rejects.toBeInstanceOf(AnalysisConfirmationRequiredError);
    const confirmed = await journal.recordPending({ operationId: 'two', confirmedAdditional: true, sameOperationRetry: false });
    expect(confirmed.snapshot).toMatchObject({ outcomeUnknown: true, unresolvedOperationCount: 2 });
  });

  it('serializes tabs that initialized before either one recorded a request', async () => {
    const memory = createMemoryStorage();
    const firstTab = createAnalysisOperationJournal(memory.storage, () => 2000);
    const secondTab = createAnalysisOperationJournal(memory.storage, () => 2000);
    await Promise.all([firstTab.initialize(), secondTab.initialize()]);

    const results = await Promise.allSettled([
      firstTab.recordPending({ operationId: 'tab-one', confirmedAdditional: false, sameOperationRetry: false }),
      secondTab.recordPending({ operationId: 'tab-two', confirmedAdditional: false, sameOperationRetry: false }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(rejected?.reason).toBeInstanceOf(AnalysisConfirmationRequiredError);
    const restored = createAnalysisOperationJournal(memory.storage);
    expect((await restored.initialize()).unresolvedOperationCount).toBe(1);
  });

  it('migrates an earlier pending version-one journal as an unresolved legacy operation', async () => {
    const legacy = JSON.stringify({ version: 1, revision: 4, status: 'pending', updatedAt: 1000 });
    const memory = createMemoryStorage(legacy);
    const journal = createAnalysisOperationJournal(memory.storage, () => 2000);
    const snapshot = await journal.initialize();
    expect(snapshot).toMatchObject({ outcomeUnknown: true, unresolvedOperationCount: 1, revision: 4 });
  });

  it('fails closed when the stored journal is malformed', async () => {
    const memory = createMemoryStorage('{not-json');
    const journal = createAnalysisOperationJournal(memory.storage, () => 1000);
    const snapshot = await journal.initialize();
    expect(snapshot).toMatchObject({ ready: true, outcomeUnknown: true, corrupt: true, unresolvedOperationCount: 1 });
  });

  it('does not dispatch safely when persistent writes fail', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage);
    await journal.initialize();
    memory.setFailWrite(true);

    await expect(journal.recordPending({ operationId: 'blocked', confirmedAdditional: false, sameOperationRetry: false }))
      .rejects.toThrow('write unavailable');
    expect(journal.getSnapshot()).toMatchObject({ outcomeUnknown: true, corrupt: true });
  });

  it('does not start analysis if recovery storage cannot be read', async () => {
    const memory = createMemoryStorage();
    memory.setFailRead(true);
    const journal = createAnalysisOperationJournal(memory.storage);

    await expect(journal.initialize()).rejects.toThrow('read unavailable');
    expect(journal.getSnapshot()).toMatchObject({ ready: false, outcomeUnknown: true });
  });

  it('keeps earlier uncertainty if a matching resolved entry cannot be written', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage);
    await journal.initialize();
    await journal.recordPending({ operationId: 'one', confirmedAdditional: false, sameOperationRetry: false });
    await journal.recordPending({ operationId: 'two', confirmedAdditional: true, sameOperationRetry: false });
    memory.setFailWrite(true);

    await expect(journal.markResolved('two')).rejects.toThrow('write unavailable');
    expect(journal.getSnapshot()).toMatchObject({ outcomeUnknown: true, corrupt: true, unresolvedOperationCount: 2 });
  });

  it('does not let one operation retry bypass confirmation for another unresolved operation', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 2000);
    await journal.initialize();
    await journal.recordPending({ operationId: 'operation-a', confirmedAdditional: false, sameOperationRetry: false });
    await journal.recordPending({ operationId: 'operation-b', confirmedAdditional: true, sameOperationRetry: false });

    await expect(journal.recordPending({
      operationId: 'operation-a',
      confirmedAdditional: false,
      sameOperationRetry: true,
    })).rejects.toBeInstanceOf(AnalysisConfirmationRequiredError);

    const confirmedFresh = await journal.recordPending({
      operationId: 'operation-a',
      confirmedAdditional: true,
      sameOperationRetry: true,
    });
    expect(confirmedFresh.operationId).not.toBe('operation-a');
    expect(confirmedFresh.snapshot).toMatchObject({ outcomeUnknown: true, unresolvedOperationCount: 3 });
  });


});
