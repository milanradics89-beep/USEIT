import { describe, expect, it } from 'vitest';
import { createAnalysisOperationJournal, type AnalysisOperationJournalStorage } from '../core/intelligence/analysisOperationJournal';

function createMemoryStorage(initial: string | null = null) {
  let value = initial;
  let failRead = false;
  let failWrite = false;
  const storage: AnalysisOperationJournalStorage = {
    async read() {
      if (failRead) throw new Error('read unavailable');
      return value;
    },
    async write(contents) {
      if (failWrite) throw new Error('write unavailable');
      value = contents;
    },
  };
  return {
    storage,
    get value() { return value; },
    setFailRead(value: boolean) { failRead = value; },
    setFailWrite(value: boolean) { failWrite = value; },
  };
}

describe('durable analysis operation journal', () => {
  it('starts clear when no previous operation exists', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage, () => 1000);
    const snapshot = await journal.initialize();
    expect(snapshot).toMatchObject({ ready: true, outcomeUnknown: false, revision: 0 });
  });

  it('persists pending state before dispatch and restores it in a new app process', async () => {
    const memory = createMemoryStorage();
    const firstProcess = createAnalysisOperationJournal(memory.storage, () => 2000);
    await firstProcess.initialize();
    await firstProcess.recordPending();

    const secondProcess = createAnalysisOperationJournal(memory.storage, () => 3000);
    const restored = await secondProcess.initialize();
    expect(restored).toMatchObject({ ready: true, outcomeUnknown: true, revision: 1 });
  });

  it('uses a resolved tombstone so a crash after a successful response does not restore an old pending record', async () => {
    const memory = createMemoryStorage();
    const firstProcess = createAnalysisOperationJournal(memory.storage, () => 2000);
    await firstProcess.initialize();
    await firstProcess.recordPending();
    await firstProcess.markResolved();

    const secondProcess = createAnalysisOperationJournal(memory.storage, () => 3000);
    const restored = await secondProcess.initialize();
    expect(restored).toMatchObject({ ready: true, outcomeUnknown: false, revision: 2 });
  });

  it('fails closed when the stored journal is malformed', async () => {
    const memory = createMemoryStorage('{not-json');
    const journal = createAnalysisOperationJournal(memory.storage);
    const snapshot = await journal.initialize();
    expect(snapshot).toMatchObject({ ready: true, outcomeUnknown: true, corrupt: true });
  });

  it('does not dispatch safely when persistent writes fail', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage);
    await journal.initialize();
    memory.setFailWrite(true);

    await expect(journal.recordPending()).rejects.toThrow('write unavailable');
    expect(journal.getSnapshot()).toMatchObject({ ready: true, outcomeUnknown: true, corrupt: true });
  });

  it('does not start analysis if recovery storage cannot be read', async () => {
    const memory = createMemoryStorage();
    memory.setFailRead(true);
    const journal = createAnalysisOperationJournal(memory.storage);

    await expect(journal.initialize()).rejects.toThrow('read unavailable');
    expect(journal.getSnapshot()).toMatchObject({ ready: false, outcomeUnknown: true });
  });

  it('keeps the previous unknown outcome if the resolved tombstone cannot be written', async () => {
    const memory = createMemoryStorage();
    const journal = createAnalysisOperationJournal(memory.storage);
    await journal.initialize();
    await journal.recordPending();
    memory.setFailWrite(true);

    await expect(journal.markResolved()).rejects.toThrow('write unavailable');
    expect(journal.getSnapshot()).toMatchObject({ outcomeUnknown: true, corrupt: true });
  });
});
