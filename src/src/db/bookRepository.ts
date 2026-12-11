import { retailBarcodeVariants } from '../barcode/barcodeFormats';
import { db, LibrarinDB } from './catalogDb';
import {
  getCatalogKind,
  type BookMedia,
  type BookRecord,
  type BookWithMedia,
  type CatalogKind,
  type EnrichmentStatus,
  type ReadStatus,
} from '../types/book';
import {
  DEFAULT_SETTINGS,
  clampMinShotIntervalSeconds,
  normalizeScanFlow,
  type AppSettings,
  type EnrichmentProviderSettings,
} from '../types/settings';
import { newId } from '../utils/id';
import { normalizeIsbn } from '../utils/isbn';

const SETTINGS_KEY = 'app_settings';

export type NewBookInput = Omit<
  BookRecord,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'copyCount'
  | 'userEditedFields'
  | 'enrichmentStatus'
  | 'readStatus'
  | 'authors'
  | 'genres'
  | 'tags'
  | 'identifiers'
> & {
  id?: string;
  authors?: string[];
  genres?: string[];
  tags?: string[];
  identifiers?: Record<string, string>;
  readStatus?: ReadStatus;
  copyCount?: number;
  enrichmentStatus?: EnrichmentStatus;
  userEditedFields?: string[];
  createdAt?: string;
  updatedAt?: string;
};

export interface ListBooksFilter {
  mediaType?: CatalogKind;
  search?: string;
  location?: string;
  tag?: string;
  readStatus?: ReadStatus;
  enrichmentStatus?: EnrichmentStatus;
}

export async function createBook(
  input: NewBookInput,
  media?: Omit<BookMedia, 'bookId'>,
  database: LibrarinDB = db,
): Promise<BookRecord> {
  const now = new Date().toISOString();
  const id = input.id?.trim() || newId();

  const record: BookRecord = {
    ...input,
    id,
    isbn13: input.isbn13 ? normalizeIsbn(input.isbn13) : undefined,
    isbn10: input.isbn10 ? normalizeIsbn(input.isbn10) : undefined,
    authors: input.authors ?? [],
    genres: input.genres ?? [],
    tags: input.tags ?? [],
    identifiers: input.identifiers ?? {},
    readStatus: input.readStatus ?? 'Unread',
    copyCount: input.copyCount ?? 1,
    enrichmentStatus: input.enrichmentStatus ?? (input.mediaType === 'music' ? 'manual' : 'pending'),
    userEditedFields: input.userEditedFields ?? [],
    createdAt: input.createdAt ?? now,
    updatedAt: input.updatedAt ?? now,
  };

  await database.transaction('rw', database.books, database.media, async () => {
    await database.books.add(record);
    if (media && Object.values(media).some((v) => v !== undefined)) {
      await database.media.put({ ...media, bookId: id });
    }
  });

  return record;
}

export interface UpdateBookOptions {
  markUserEdited?: boolean;
  media?: Partial<Omit<BookMedia, 'bookId'>>;
  mediaType?: CatalogKind;
}

export async function updateBook(
  id: string,
  changes: Partial<Omit<BookRecord, 'id' | 'createdAt'>>,
  options: UpdateBookOptions = {},
  database: LibrarinDB = db,
): Promise<BookRecord | undefined> {
  return database.transaction('rw', database.books, database.media, async () => {
    const existing = await database.books.get(id);
    if (!existing || (options.mediaType && getCatalogKind(existing) !== options.mediaType)) {
      return undefined;
    }

    const editedSet = new Set([...existing.userEditedFields, ...(changes.userEditedFields ?? [])]);
    if (options.markUserEdited) {
      for (const key of Object.keys(changes)) {
        if (key !== 'updatedAt' && key !== 'userEditedFields') {
          editedSet.add(key);
        }
      }
    }

    const updated: BookRecord = {
      ...existing,
      ...changes,
      isbn13:
        changes.isbn13 !== undefined
          ? changes.isbn13
            ? normalizeIsbn(changes.isbn13)
            : undefined
          : existing.isbn13,
      isbn10:
        changes.isbn10 !== undefined
          ? changes.isbn10
            ? normalizeIsbn(changes.isbn10)
            : undefined
          : existing.isbn10,
      userEditedFields: Array.from(editedSet),
      updatedAt: new Date().toISOString(),
    };

    await database.books.put(updated);

    if (options.media) {
      const existingMedia = await database.media.get(id);
      await database.media.put({
        ...(existingMedia ?? { bookId: id }),
        ...options.media,
        bookId: id,
      });
    }

    return updated;
  });
}

export async function deleteBooks(
  ids: string[],
  database: LibrarinDB = db,
  mediaType?: CatalogKind,
): Promise<void> {
  if (ids.length === 0) return;

  await database.transaction('rw', database.books, database.media, async () => {
    const scopedIds = mediaType
      ? (await database.books.bulkGet(ids)).flatMap((record) =>
          record && getCatalogKind(record) === mediaType ? [record.id] : [],
        )
      : ids;
    await database.books.bulkDelete(scopedIds);
    await database.media.bulkDelete(scopedIds);
  });
}

/**
 * Removes one or more stored images from a book's media record without
 * touching the book metadata itself.
 */
export async function clearBookMedia(
  id: string,
  keys: (keyof Omit<BookMedia, 'bookId'>)[],
  database: LibrarinDB = db,
): Promise<void> {
  if (keys.length === 0) return;

  await database.transaction('rw', database.media, async () => {
    const existing = await database.media.get(id);
    if (!existing) return;
    const next: BookMedia = { ...existing };
    for (const key of keys) {
      delete next[key];
    }
    await database.media.put(next);
  });
}

export async function getBookWithMedia(
  id: string,
  database: LibrarinDB = db,
): Promise<BookWithMedia | undefined> {
  const book = await database.books.get(id);
  if (!book) return undefined;
  const media = await database.media.get(id);
  return { book, media };
}

export function matchesCatalogSearch(record: BookRecord, search: string): boolean {
  const query = search.trim().toLowerCase();
  if (!query) return true;

  const details = getCatalogKind(record) === 'music'
    ? [record.artistCredit, record.musicFormat, record.publishedDate]
    : [record.subtitle, record.isbn13, record.isbn10, record.series, record.publisher, ...record.authors];
  return [record.title, record.barcodeText, record.location, record.notes, ...record.tags, ...details]
    .join(' ')
    .toLowerCase()
    .includes(query);
}

export async function listBooks(
  filter: ListBooksFilter = {},
  database: LibrarinDB = db,
): Promise<BookRecord[]> {
  let records: BookRecord[];

  if (filter.location) {
    records = await database.books
      .where('location')
      .equals(filter.location)
      .toArray();
  } else if (filter.readStatus) {
    records = await database.books
      .where('readStatus')
      .equals(filter.readStatus)
      .toArray();
  } else if (filter.enrichmentStatus) {
    records = await database.books
      .where('enrichmentStatus')
      .equals(filter.enrichmentStatus)
      .toArray();
  } else if (filter.tag) {
    records = await database.books.where('tags').equals(filter.tag).toArray();
  } else {
    records = await database.books.orderBy('createdAt').reverse().toArray();
  }

  return records
    .filter((b) => {
      if (filter.mediaType && getCatalogKind(b) !== filter.mediaType) return false;
      if (filter.location && b.location !== filter.location) return false;
      if (filter.readStatus && b.readStatus !== filter.readStatus) return false;
      if (
        filter.enrichmentStatus &&
        b.enrichmentStatus !== filter.enrichmentStatus
      ) {
        return false;
      }
      if (filter.tag && !b.tags.includes(filter.tag)) return false;

      return !filter.search || matchesCatalogSearch(b, filter.search);
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function findDuplicatesByIsbnOrBarcode(
  query: { isbn13?: string; isbn10?: string; barcodeText?: string },
  database: LibrarinDB = db,
  mediaType: CatalogKind = 'books',
): Promise<BookRecord[]> {
  const matches = new Map<string, BookRecord>();

  if (mediaType === 'books' && query.isbn13) {
    const norm13 = normalizeIsbn(query.isbn13);
    const by13 = await database.books.where('isbn13').equals(norm13).toArray();
    for (const b of by13) matches.set(b.id, b);
  }

  if (mediaType === 'books' && query.isbn10) {
    const norm10 = normalizeIsbn(query.isbn10);
    const by10 = await database.books.where('isbn10').equals(norm10).toArray();
    for (const b of by10) matches.set(b.id, b);
  }

  if (query.barcodeText) {
    const trimmed = query.barcodeText.trim();
    const candidates =
      mediaType === 'music'
        ? Array.from(new Set([trimmed, ...retailBarcodeVariants(trimmed)]))
        : [trimmed];
    const byBarcode =
      candidates.length > 1
        ? await database.books.where('barcodeText').anyOf(candidates).toArray()
        : await database.books.where('barcodeText').equals(trimmed).toArray();
    for (const b of byBarcode) matches.set(b.id, b);
  }

  return Array.from(matches.values()).filter((b) => getCatalogKind(b) === mediaType);
}

export async function getPendingEnrichmentBooks(
  database: LibrarinDB = db,
): Promise<BookRecord[]> {
  return database.books
    .where('enrichmentStatus')
    .anyOf(['pending', 'partial'])
    .filter((b) => getCatalogKind(b) === 'books')
    .toArray();
}

export async function bulkUpdateBooks(
  ids: string[],
  changes: Partial<Omit<BookRecord, 'id' | 'createdAt'>>,
  database: LibrarinDB = db,
  mediaType?: CatalogKind,
): Promise<number> {
  if (ids.length === 0) return 0;

  return database.transaction('rw', database.books, async () => {
    const existing = await database.books.bulkGet(ids);
    const now = new Date().toISOString();
    const toUpdate: BookRecord[] = [];

    for (const book of existing) {
      if (!book || (mediaType && getCatalogKind(book) !== mediaType)) continue;
      toUpdate.push({
        ...book,
        ...changes,
        updatedAt: now,
      });
    }

    if (toUpdate.length > 0) {
      await database.books.bulkPut(toUpdate);
    }
    return toUpdate.length;
  });
}

export async function getSettings(
  database: LibrarinDB = db,
): Promise<AppSettings> {
  const row = await database.settings.get(SETTINGS_KEY);
  if (!row) {
    return {
      ...DEFAULT_SETTINGS,
      enabledProviders: { ...DEFAULT_SETTINGS.enabledProviders },
      defaultExportColumns: [...DEFAULT_SETTINGS.defaultExportColumns],
      stickyTags: [...DEFAULT_SETTINGS.stickyTags],
      scanFlow: normalizeScanFlow(DEFAULT_SETTINGS.scanFlow),
    };
  }
  // Migrate legacy proxy/API settings to customApiUrl (custom metadata API rename).
  const legacy = row.value as AppSettings & {
    goodreadsProxyUrl?: string;
    librarinApiUrl?: string;
    librarinApiKey?: string;
  };
  const legacyProxyUrl = legacy.goodreadsProxyUrl;
  const legacyApiUrl = legacy.librarinApiUrl;
  const legacyApiKey = legacy.librarinApiKey;
  const { goodreadsProxyUrl: _droppedUrl, librarinApiUrl: _droppedApi, librarinApiKey: _droppedKey, ...rest } = legacy;
  const legacyProviders: (EnrichmentProviderSettings & { goodreads?: boolean }) =
    (rest.enabledProviders as (EnrichmentProviderSettings & { goodreads?: boolean }) | undefined) ??
    { ...DEFAULT_SETTINGS.enabledProviders };
  const { goodreads: legacyGoodreads, ...restProviders } = legacyProviders;
  return {
    ...DEFAULT_SETTINGS,
    ...rest,
    customApiUrl:
      rest.customApiUrl ?? (legacyApiUrl?.trim() || legacyProxyUrl?.trim() || undefined),
    customApiKey: rest.customApiKey ?? (legacyApiKey?.trim() || undefined),
    minShotIntervalSeconds: clampMinShotIntervalSeconds(
      row.value.minShotIntervalSeconds,
    ),
    enabledProviders: {
      ...DEFAULT_SETTINGS.enabledProviders,
      ...restProviders,
      customApi: restProviders.customApi ?? legacyGoodreads ?? DEFAULT_SETTINGS.enabledProviders.customApi,
    },
    defaultExportColumns:
      row.value.defaultExportColumns ?? DEFAULT_SETTINGS.defaultExportColumns,
    stickyTags: row.value.stickyTags ?? DEFAULT_SETTINGS.stickyTags,
    scanFlow: normalizeScanFlow(row.value.scanFlow),
  };
}

export async function saveSettings(
  settings: Partial<AppSettings>,
  database: LibrarinDB = db,
): Promise<AppSettings> {
  const current = await getSettings(database);
  const merged: AppSettings = {
    ...current,
    ...settings,
    minShotIntervalSeconds: clampMinShotIntervalSeconds(
      settings.minShotIntervalSeconds ?? current.minShotIntervalSeconds,
    ),
    enabledProviders: {
      ...current.enabledProviders,
      ...settings.enabledProviders,
    },
    scanFlow: normalizeScanFlow(settings.scanFlow ?? current.scanFlow),
  };
  await database.settings.put({ key: SETTINGS_KEY, value: merged });
  return merged;
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return false;
  }

  try {
    const alreadyPersisted = await navigator.storage.persisted?.();
    if (alreadyPersisted) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}
