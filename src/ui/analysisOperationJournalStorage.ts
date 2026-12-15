import { Platform } from 'react-native';
import { File, Paths } from 'expo-file-system';
import type { AnalysisOperationJournalStorage } from '../core/intelligence/analysisOperationJournal';

const JOURNAL_FILE = 'useit-analysis-operation-v1.json';
const JOURNAL_TEMP_FILE = 'useit-analysis-operation-v1.tmp';
const WEB_STORAGE_KEY = 'useit.analysis-operation-journal.v1';

function getNativeFile(name: string): File {
  return new File(Paths.document, name);
}

export const analysisOperationJournalStorage: AnalysisOperationJournalStorage = {
  async read() {
    if (Platform.OS === 'web') {
      if (typeof localStorage === 'undefined') {
        throw new Error('Browser storage is unavailable; analysis is blocked until recovery state can be checked.');
      }
      return localStorage.getItem(WEB_STORAGE_KEY);
    }

    // A temp file is preferred because it may represent a newer write that was
    // interrupted before its final move. Malformed temp data is treated as unknown.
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
