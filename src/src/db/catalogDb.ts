import Dexie, { type Table } from 'dexie';
import type { BookMedia, BookRecord } from '../types/book';
import type { AppSettings } from '../types/settings';

export interface SettingsRow {
  key: string;
  value: AppSettings;
}

export class LibrarinDB extends Dexie {
  books!: Table<BookRecord, string>;
  media!: Table<BookMedia, string>;
  settings!: Table<SettingsRow, string>;

  constructor(dbName = 'LibrarinDB') {
    super(dbName);
    this.version(1).stores({
      books:
        'id, isbn13, isbn10, barcodeText, title, location, enrichmentStatus, readStatus, createdAt, *authors, *tags',
      media: 'bookId',
      settings: 'key',
    });
  }
}

export const db = new LibrarinDB();
