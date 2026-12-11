import {
  getPendingEnrichmentBooks,
  getSettings,
  updateBook,
} from '../db/bookRepository';
import { db, type LibrarinDB } from '../db/catalogDb';
import { getCatalogKind, type BookRecord, type EnrichmentStatus } from '../types/book';
import type { AppSettings } from '../types/settings';
import { normalizeIsbn } from '../utils/isbn';
import { fetchGoogleBooks } from './googleBooksClient';
import { fetchMetadataViaCustomApi } from './customApiClient';
import {
  buildOpenLibrarySearchUrl,
  fetchOpenLibraryByIsbn,
  RateLimitError,
} from './openLibraryClient';

export interface EnrichmentResult {
  status: EnrichmentStatus;
  fields: Partial<BookRecord>;
  book: BookRecord;
  rateLimited?: boolean;
  retryAfterMs?: number;
}

export interface EnrichBookOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  isOnline?: () => boolean;
  fetchImpl?: typeof fetch;
}

export type EnrichBatchProgressCallback = (
  done: number,
  total: number,
  currentTitle: string,
) => void;

export interface EnrichPendingBatchOptions {
  database?: LibrarinDB;
  settings?: AppSettings;
  delayMs?: number;
  baseBackoffMs?: number;
  maxRetries?: number;
  isOnline?: () => boolean;
  fetchImpl?: typeof fetch;
}

export interface EnrichPendingBatchSummary {
  total: number;
  processed: number;
  enriched: number;
  partial: number;
  notFound: number;
  pending: number;
}

function defaultIsOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : true;
}

function hasNonEmptyValue(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val as object).length > 0;
  return true;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function mergeEnrichmentFields(
  book: BookRecord,
  providerPatches: Array<{
    source: 'open_library' | 'google_books' | 'custom_api';
    patch: Partial<BookRecord>;
  }>,
): Partial<BookRecord> {
  const edited = new Set(book.userEditedFields);
  const fields: Partial<BookRecord> = {};

  const mergedIdentifiers: Record<string, string> = {
    ...(book.identifiers ?? {}),
  };
  let identifiersAdded = false;

  const currentValue = <K extends keyof BookRecord>(
    key: K,
  ): BookRecord[K] | undefined => {
    if (key in fields && fields[key] !== undefined) {
      return fields[key] as BookRecord[K];
    }
    return book[key];
  };

  const trySet = <K extends keyof BookRecord>(
    key: K,
    incoming: BookRecord[K] | undefined,
    allowOverride = false,
  ) => {
    if (edited.has(key as string)) return;
    if (!hasNonEmptyValue(incoming)) return;
    if (!allowOverride && hasNonEmptyValue(currentValue(key))) return;
    fields[key] = incoming;
  };

  const mergedGenres = [...(book.genres ?? [])];
  const seenGenres = new Set(mergedGenres.map((g) => g.toLowerCase()));
  let genresAdded = false;

  for (const { source, patch } of providerPatches) {
    trySet('title', patch.title);
    trySet('subtitle', patch.subtitle);
    trySet('authors', patch.authors);
    trySet('series', patch.series);
    trySet('seriesIndex', patch.seriesIndex);
    trySet('publisher', patch.publisher);
    trySet('publishedDate', patch.publishedDate);
    trySet('edition', patch.edition);
    trySet('language', patch.language);
    trySet('pageCount', patch.pageCount);
    trySet('description', patch.description);
    trySet(
      'isbn13',
      patch.isbn13 ? normalizeIsbn(patch.isbn13) : undefined,
    );
    trySet(
      'isbn10',
      patch.isbn10 ? normalizeIsbn(patch.isbn10) : undefined,
    );

    if (!edited.has('genres') && Array.isArray(patch.genres)) {
      for (const rawGenre of patch.genres) {
        const clean = rawGenre.trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (!seenGenres.has(lower)) {
          seenGenres.add(lower);
          mergedGenres.push(clean);
          genresAdded = true;
        }
      }
    }

    // Custom API ratings override Google Books ratings when available and not user-edited
    const allowRatingOverride = source === 'custom_api';
    if (patch.ratingExternal !== undefined) {
      trySet('ratingExternal', patch.ratingExternal, allowRatingOverride);
      if (
        !edited.has('ratingSource') &&
        fields.ratingExternal === patch.ratingExternal &&
        patch.ratingSource
      ) {
        fields.ratingSource = patch.ratingSource;
      }
    }
    if (patch.ratingCount !== undefined) {
      trySet('ratingCount', patch.ratingCount, allowRatingOverride);
    }

    trySet('externalUrl', patch.externalUrl, source === 'custom_api');

    if (!edited.has('identifiers') && patch.identifiers) {
      for (const [k, v] of Object.entries(patch.identifiers)) {
        if (v && v.trim()) {
          mergedIdentifiers[k] = v.trim();
          identifiersAdded = true;
        }
      }
    }
  }

  if (!edited.has('genres') && genresAdded) {
    fields.genres = mergedGenres;
  }

  if (!edited.has('identifiers') && identifiersAdded) {
    fields.identifiers = mergedIdentifiers;
  }

  return fields;
}

export async function enrichBook(
  book: BookRecord,
  settings: AppSettings,
  options: EnrichBookOptions = {},
): Promise<EnrichmentResult> {
  if (getCatalogKind(book) !== 'books') {
    return { status: book.enrichmentStatus, fields: {}, book };
  }
  const isOnline = options.isOnline ?? defaultIsOnline;
  if (!isOnline()) {
    return {
      status: 'pending',
      fields: {},
      book: { ...book, enrichmentStatus: 'pending' },
    };
  }

  const { openLibrary, googleBooks, customApi } = settings.enabledProviders;
  if (!openLibrary && !googleBooks && !customApi) {
    return {
      status: book.enrichmentStatus,
      fields: {},
      book,
    };
  }

  const primaryIsbn = book.isbn13 ?? book.isbn10;
  const providerPatches: Array<{
    source: 'open_library' | 'google_books' | 'custom_api';
    patch: Partial<BookRecord>;
  }> = [];

  let anyProviderMatched = false;
  let anyProviderFailedOrRateLimited = false;
  let rateLimited = false;
  let retryAfterMs: number | undefined;

  // 1. Open Library (Priority 1)
  if (openLibrary && primaryIsbn) {
    try {
      const olPatch = await fetchOpenLibraryByIsbn(primaryIsbn, {
        timeoutMs: options.timeoutMs ?? 8000,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      });
      if (olPatch) {
        anyProviderMatched = true;
        providerPatches.push({ source: 'open_library', patch: olPatch });
      }
    } catch (err) {
      anyProviderFailedOrRateLimited = true;
      if (err instanceof RateLimitError) {
        rateLimited = true;
        if (err.retryAfterMs !== undefined) {
          retryAfterMs = Math.max(retryAfterMs ?? 0, err.retryAfterMs);
        }
      }
    }
  }

  // Determine effective title/authors after Open Library for fallback queries
  const olTitle = providerPatches[0]?.patch.title;
  const olAuthors = providerPatches[0]?.patch.authors;
  const effectiveTitle = book.title.trim() || olTitle || '';
  const effectiveAuthors =
    book.authors.length > 0 ? book.authors : (olAuthors ?? []);

  // 2. Google Books (Priority 2)
  if (googleBooks && (primaryIsbn || effectiveTitle)) {
    try {
      const gbPatch = await fetchGoogleBooks(
        {
          isbn: primaryIsbn,
          title: effectiveTitle || undefined,
          authors: effectiveAuthors,
        },
        {
          timeoutMs: options.timeoutMs ?? 8000,
          signal: options.signal,
          fetchImpl: options.fetchImpl,
        },
      );
      if (gbPatch) {
        anyProviderMatched = true;
        providerPatches.push({ source: 'google_books', patch: gbPatch });
      }
    } catch (err) {
      anyProviderFailedOrRateLimited = true;
      if (err instanceof RateLimitError) {
        rateLimited = true;
        if (err.retryAfterMs !== undefined) {
          retryAfterMs = Math.max(retryAfterMs ?? 0, err.retryAfterMs);
        }
      }
    }
  }

  // 3. Optional custom metadata API (Priority 3 - best effort)
  if (customApi && primaryIsbn && settings.customApiUrl?.trim()) {
    const customPatch = await fetchMetadataViaCustomApi(
      primaryIsbn,
      settings.customApiUrl,
      settings.customApiKey,
      {
        timeoutMs: 5000,
        signal: options.signal,
        fetchImpl: options.fetchImpl,
      },
    );
    if (customPatch) {
      anyProviderMatched = true;
      providerPatches.push({ source: 'custom_api', patch: customPatch });
    }
  }

  const fields = mergeEnrichmentFields(book, providerPatches);

  // Populate a fallback Open Library search link if externalUrl is still empty and not user-edited
  const edited = new Set(book.userEditedFields);
  const finalIsbnOrTitle =
    fields.isbn13 ??
    book.isbn13 ??
    fields.isbn10 ??
    book.isbn10 ??
    fields.title ??
    book.title;

  if (
    !edited.has('externalUrl') &&
    !book.externalUrl &&
    !fields.externalUrl &&
    finalIsbnOrTitle?.trim()
  ) {
    fields.externalUrl = buildOpenLibrarySearchUrl(finalIsbnOrTitle);
  }

  const mergedBook: BookRecord = {
    ...book,
    ...fields,
  };

  const hasTitle = mergedBook.title.trim().length > 0;
  const hasAuthors = mergedBook.authors.length > 0;
  const hasExtraMetadata = Boolean(
    mergedBook.description?.trim() ||
      mergedBook.publisher?.trim() ||
      mergedBook.publishedDate?.trim() ||
      mergedBook.pageCount ||
      mergedBook.genres.length > 0 ||
      mergedBook.ratingExternal !== undefined,
  );

  let status: EnrichmentStatus;
  if (!anyProviderMatched) {
    if (rateLimited && !hasTitle) {
      status = 'pending';
    } else {
      status = 'not_found';
    }
  } else if (
    hasTitle &&
    hasAuthors &&
    hasExtraMetadata &&
    !anyProviderFailedOrRateLimited
  ) {
    status = 'enriched';
  } else {
    status = 'partial';
  }

  fields.enrichmentStatus = status;
  mergedBook.enrichmentStatus = status;

  return {
    status,
    fields,
    book: mergedBook,
    rateLimited,
    retryAfterMs,
  };
}

export async function enrichBooksBatch(
  records: BookRecord[],
  onProgress?: EnrichBatchProgressCallback,
  signal?: AbortSignal,
  options: EnrichPendingBatchOptions = {},
): Promise<EnrichPendingBatchSummary> {
  const books = records.filter((record) => getCatalogKind(record) === 'books');
  const database = options.database ?? db;
  const isOnline = options.isOnline ?? defaultIsOnline;
  const delayMs = options.delayMs ?? 400;
  const baseBackoffMs = options.baseBackoffMs ?? 1000;
  const maxRetries = options.maxRetries ?? 3;

  const settings = options.settings ?? (await getSettings(database));
  const total = books.length;

  const summary: EnrichPendingBatchSummary = {
    total,
    processed: 0,
    enriched: 0,
    partial: 0,
    notFound: 0,
    pending: 0,
  };

  if (total === 0 || !isOnline()) {
    summary.pending = total;
    return summary;
  }

  for (let i = 0; i < books.length; i++) {
    if (signal?.aborted || !isOnline()) {
      summary.pending += books.length - i;
      break;
    }

    const book = books[i]!;
    const displayTitle =
      book.title.trim() || book.isbn13 || book.isbn10 || `Book #${i + 1}`;

    onProgress?.(i, total, displayTitle);

    let attempt = 0;
    let result: EnrichmentResult | undefined;

    while (attempt <= maxRetries) {
      if (signal?.aborted) break;

      result = await enrichBook(book, settings, {
        signal,
        isOnline,
        fetchImpl: options.fetchImpl,
      });

      if (!result.rateLimited || attempt === maxRetries) {
        break;
      }

      attempt += 1;
      const backoff = baseBackoffMs * Math.pow(2, attempt - 1);
      const waitMs = Math.max(backoff, result.retryAfterMs ?? 0);
      await sleepWithAbort(waitMs, signal);
    }

    if (signal?.aborted) {
      summary.pending += books.length - i;
      break;
    }

    if (result) {
      await updateBook(
        book.id,
        {
          ...result.fields,
          enrichmentStatus: result.status,
        },
        { markUserEdited: false, mediaType: 'books' },
        database,
      );

      summary.processed += 1;
      if (result.status === 'enriched') summary.enriched += 1;
      else if (result.status === 'partial') summary.partial += 1;
      else if (result.status === 'not_found') summary.notFound += 1;
      else summary.pending += 1;
    }

    onProgress?.(
      i + 1,
      total,
      result?.book.title.trim() || displayTitle,
    );

    if (i < books.length - 1 && !signal?.aborted) {
      await sleepWithAbort(delayMs, signal);
    }
  }

  return summary;
}

export async function enrichPendingBatch(
  onProgress?: EnrichBatchProgressCallback,
  signal?: AbortSignal,
  options: EnrichPendingBatchOptions = {},
): Promise<EnrichPendingBatchSummary> {
  const database = options.database ?? db;
  const pendingBooks = await getPendingEnrichmentBooks(database);
  return enrichBooksBatch(pendingBooks, onProgress, signal, options);
}
