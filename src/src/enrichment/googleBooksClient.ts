import type { BookRecord } from '../types/book';
import { isValidIsbn10, isValidIsbn13, normalizeIsbn } from '../utils/isbn';
import { RateLimitError } from './openLibraryClient';

export interface GoogleBooksQuery {
  isbn?: string;
  title?: string;
  authors?: string[];
}

export interface GoogleBooksClientOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

interface GoogleBooksIndustryIdentifier {
  type?: string;
  identifier?: string;
}

interface GoogleBooksVolumeInfo {
  title?: string;
  subtitle?: string;
  authors?: string[];
  publisher?: string;
  publishedDate?: string;
  description?: string;
  industryIdentifiers?: GoogleBooksIndustryIdentifier[];
  pageCount?: number;
  categories?: string[];
  averageRating?: number;
  ratingsCount?: number;
  language?: string;
  infoLink?: string;
  canonicalVolumeLink?: string;
}

interface GoogleBooksVolumeItem {
  id?: string;
  volumeInfo?: GoogleBooksVolumeInfo;
}

interface GoogleBooksResponse {
  totalItems?: number;
  items?: GoogleBooksVolumeItem[];
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (!headerVal) return undefined;
  const seconds = Number(headerVal);
  if (!Number.isNaN(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  return undefined;
}

function createSignalWithTimeout(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const onAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onAbort);
    },
  };
}

export function buildGoogleBooksSearchQuery(query: GoogleBooksQuery): string | null {
  const cleanIsbn = query.isbn ? normalizeIsbn(query.isbn) : '';
  if (cleanIsbn) {
    return `isbn:${cleanIsbn}`;
  }

  const cleanTitle = query.title?.trim();
  if (!cleanTitle) {
    return null;
  }

  const parts = [`intitle:${cleanTitle}`];
  const primaryAuthor = query.authors?.[0]?.trim();
  if (primaryAuthor) {
    parts.push(`inauthor:${primaryAuthor}`);
  }
  return parts.join('+');
}

function mapGoogleVolumeItem(item: GoogleBooksVolumeItem): Partial<BookRecord> | null {
  const info = item.volumeInfo;
  if (!info) return null;

  const result: Partial<BookRecord> = {};
  const identifiers: Record<string, string> = {};

  if (item.id?.trim()) {
    identifiers.google = item.id.trim();
  }

  if (info.title?.trim()) {
    result.title = info.title.trim();
  }
  if (info.subtitle?.trim()) {
    result.subtitle = info.subtitle.trim();
  }
  if (Array.isArray(info.authors) && info.authors.length > 0) {
    const authors = info.authors.map((a) => a.trim()).filter(Boolean);
    if (authors.length > 0) {
      result.authors = authors;
    }
  }
  if (info.publisher?.trim()) {
    result.publisher = info.publisher.trim();
  }
  if (info.publishedDate?.trim()) {
    result.publishedDate = info.publishedDate.trim();
  }
  if (info.description?.trim()) {
    result.description = info.description.trim();
  }
  if (typeof info.pageCount === 'number' && info.pageCount > 0) {
    result.pageCount = info.pageCount;
  }
  if (info.language?.trim()) {
    result.language = info.language.trim();
  }
  if (Array.isArray(info.categories) && info.categories.length > 0) {
    const genres = info.categories.map((c) => c.trim()).filter(Boolean);
    if (genres.length > 0) {
      result.genres = genres;
    }
  }

  if (typeof info.averageRating === 'number' && info.averageRating > 0) {
    result.ratingExternal = info.averageRating;
    result.ratingSource = 'google_books';
  }
  if (typeof info.ratingsCount === 'number' && info.ratingsCount >= 0) {
    result.ratingCount = info.ratingsCount;
    if (!result.ratingSource && result.ratingExternal !== undefined) {
      result.ratingSource = 'google_books';
    }
  }

  if (Array.isArray(info.industryIdentifiers)) {
    for (const ident of info.industryIdentifiers) {
      const rawId = ident.identifier ? normalizeIsbn(ident.identifier) : '';
      if (!rawId) continue;
      if (ident.type === 'ISBN_13' && isValidIsbn13(rawId)) {
        result.isbn13 = rawId;
      } else if (ident.type === 'ISBN_10' && isValidIsbn10(rawId)) {
        result.isbn10 = rawId;
      }
    }
  }

  const externalLink = info.canonicalVolumeLink?.trim() || info.infoLink?.trim();
  if (externalLink) {
    result.externalUrl = externalLink;
  }

  if (Object.keys(identifiers).length > 0) {
    result.identifiers = identifiers;
  }

  const hasMeaningfulField = Boolean(
    result.title ||
      result.description ||
      (result.authors && result.authors.length > 0) ||
      result.publisher ||
      result.pageCount ||
      (result.genres && result.genres.length > 0) ||
      result.ratingExternal !== undefined,
  );

  return hasMeaningfulField ? result : null;
}

export async function fetchGoogleBooks(
  query: GoogleBooksQuery,
  options: GoogleBooksClientOptions = {},
): Promise<Partial<BookRecord> | null> {
  const q = buildGoogleBooksSearchQuery(query);
  if (!q) return null;

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;
  const { signal, cleanup } = createSignalWithTimeout(
    timeoutMs,
    options.signal,
  );

  try {
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=3`;
    const response = await fetchFn(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });

    if (response.status === 429) {
      throw new RateLimitError(
        'Google Books rate limit exceeded',
        parseRetryAfterMs(response.headers.get('Retry-After')),
      );
    }

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as GoogleBooksResponse;
    const firstItem = data.items?.[0];
    if (!firstItem) {
      return null;
    }

    return mapGoogleVolumeItem(firstItem);
  } catch (err) {
    if (err instanceof RateLimitError) {
      throw err;
    }
    return null;
  } finally {
    cleanup();
  }
}
