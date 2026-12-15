import { Platform } from 'react-native';
import { File, Paths } from 'expo-file-system';
import type { AnalysisOperationJournalStorage } from '../core/intelligence/analysisOperationJournal';

const JOURNAL_FILE = 'useit-analysis-operation-v1.json';
const JOURNAL_TEMP_FILE = 'useit-analysis-operation-v1.tmp';
const WEB_STORAGE_KEY = 'useit.analysis-operation-journal.v1';
const WEB_LOCK_NAME = 'useit-analysis-operation-journal-v1';

type BrowserLockManager = {
  request<T>(
    name: string,
    options: { mode: 'exclusive' },
    callback: () => Promise<T>,
  ): Promise<T>;
};

let nativeLockTail: Promise<void> = Promise.resolve();

async function withNativeExclusive<T>(operation: () => Promise<T>): Promise<T> {
  const previous = nativeLockTail;
  let release!: () => void;
  nativeLockTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

async function withWebExclusive<T>(operation: () => Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined') {
    throw new Error('Browser lock support is unavailable; analysis is blocked until recovery state can be checked.');
  }
  const lockManager = (navigator as Navigator & { locks?: BrowserLockManager }).locks;
  if (!lockManager) {
    throw new Error('This browser does not support safe multi-tab analysis locking. Open USEIT in a supported browser.');
  }
  return lockManager.request(WEB_LOCK_NAME, { mode: 'exclusive' }, operation);
}

function getNativeFile(name: string): File {
  return new File(Paths.document, name);
}

export const analysisOperationJournalStorage: AnalysisOperationJournalStorage = {
  withExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return Platform.OS === 'web' ? withWebExclusive(operation) : withNativeExclusive(operation);
  },

  async read() {
    if (Platform.OS === 'web') {
      if (typeof localStorage === 'undefined') {
        throw new Error('Browser storage is unavailable; analysis is blocked until recovery state can be checked.');
      }
      return localStorage.getItem(WEB_STORAGE_KEY);
    }

    const temporary = getNativeFile(JOURNAL_TEMP_FILE);
    if (temporary.exists) return temporary.text();

    const journal = getNativeFile(JOURNAL_FILE);
    return journal.exists ? journal.text() : null;
  },

  async write(contents: string) {
    if (Platform.OS === 'web') {
      if (typeof localStorage === 'undefined') {
        throw new Error('Browser storage is unavailable; analysis was not sent.');
      }
      localStorage.setItem(WEB_STORAGE_KEY, contents);
      return;
    }

    const temporary = getNativeFile(JOURNAL_TEMP_FILE);
    temporary.create({ intermediates: true, overwrite: true });
    await temporary.write(contents);
    await temporary.move(getNativeFile(JOURNAL_FILE), { overwrite: true });
  },
};
