import type { BookRecord } from '../types/book';
import { isbn10To13, isbn13To10, normalizeIsbn } from '../utils/isbn';

export class RateLimitError extends Error {
  readonly status = 429;
  readonly retryAfterMs?: number;

  constructor(message = 'Rate limit exceeded (HTTP 429)', retryAfterMs?: number) {
    super(message);
    this.name = 'RateLimitError';
    this.retryAfterMs = retryAfterMs;
  }
}

export interface OpenLibraryClientOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export function buildOpenLibrarySearchUrl(isbnOrTitle: string): string {
  const query = isbnOrTitle.trim();
  return `https://openlibrary.org/search?q=${encodeURIComponent(query)}`;
}

interface OpenLibraryBooksDataEntry {
  url?: string;
  key?: string;
  title?: string;
  subtitle?: string;
  authors?: Array<{ name?: string; url?: string }>;
  publishers?: Array<{ name?: string }>;
  publish_date?: string;
  number_of_pages?: number;
  subjects?: Array<{ name?: string } | string>;
  identifiers?: {
    isbn_13?: string[];
    isbn_10?: string[];
    openlibrary?: string[];
    lccn?: string[];
    goodreads?: string[];
  };
  notes?: string | { value?: string };
  excerpts?: Array<{ text?: string }>;
}

interface OpenLibraryEditionJson {
  key?: string;
  title?: string;
  subtitle?: string;
  publishers?: string[];
  publish_date?: string;
  number_of_pages?: number;
  isbn_13?: string[];
  isbn_10?: string[];
  subjects?: string[];
  description?: string | { value?: string };
  authors?: Array<{ key?: string }>;
  works?: Array<{ key?: string }>;
  languages?: Array<{ key?: string }>;
}

interface OpenLibraryWorkJson {
  key?: string;
  title?: string;
  subtitle?: string;
  description?: string | { value?: string };
  subjects?: string[];
  authors?: Array<{ author?: { key?: string }; key?: string }>;
}

interface OpenLibraryAuthorJson {
  name?: string;
  personal_name?: string;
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

function extractTextValue(val?: string | { value?: string }): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val.trim() || undefined;
  if (typeof val.value === 'string') return val.value.trim() || undefined;
  return undefined;
}

function extractOlId(keyOrId?: string): string | undefined {
  if (!keyOrId) return undefined;
  const cleaned = keyOrId.trim().replace(/^\/?(books|works|authors)\//, '');
  return cleaned || undefined;
}

function mapBooksApiEntry(
  entry: OpenLibraryBooksDataEntry,
  queriedIsbn: string,
): Partial<BookRecord> | null {
  const result: Partial<BookRecord> = {};
  const identifiers: Record<string, string> = {};

  if (entry.title?.trim()) {
    result.title = entry.title.trim();
  }
  if (entry.subtitle?.trim()) {
    result.subtitle = entry.subtitle.trim();
  }

  if (Array.isArray(entry.authors) && entry.authors.length > 0) {
    const authors = entry.authors
      .map((a) => a.name?.trim())
      .filter((n): n is string => Boolean(n));
    if (authors.length > 0) {
      result.authors = authors;
    }
  }

  if (Array.isArray(entry.publishers) && entry.publishers.length > 0) {
    const pub = entry.publishers[0]?.name?.trim();
    if (pub) {
      result.publisher = pub;
    }
  }

  if (entry.publish_date?.trim()) {
    result.publishedDate = entry.publish_date.trim();
  }

  if (
    typeof entry.number_of_pages === 'number' &&
    entry.number_of_pages > 0
  ) {
    result.pageCount = entry.number_of_pages;
  }

  if (Array.isArray(entry.subjects) && entry.subjects.length > 0) {
    const genres = entry.subjects
      .map((s) => (typeof s === 'string' ? s.trim() : s.name?.trim()))
      .filter((s): s is string => Boolean(s))
      .slice(0, 12);
    if (genres.length > 0) {
      result.genres = genres;
    }
  }

  const olId =
    entry.identifiers?.openlibrary?.[0] ?? extractOlId(entry.key);
  if (olId) {
    identifiers.openlibrary = olId;
  }
  if (entry.identifiers?.lccn?.[0]) {
    identifiers.lccn = entry.identifiers.lccn[0];
  }
  if (entry.identifiers?.goodreads?.[0]) {
    identifiers.goodreads = entry.identifiers.goodreads[0];
  }

  const isbn13 =
    entry.identifiers?.isbn_13?.[0]
      ? normalizeIsbn(entry.identifiers.isbn_13[0])
      : queriedIsbn.length === 13
        ? queriedIsbn
        : isbn10To13(queriedIsbn) ?? undefined;

  const isbn10 =
    entry.identifiers?.isbn_10?.[0]
      ? normalizeIsbn(entry.identifiers.isbn_10[0])
      : queriedIsbn.length === 10
        ? queriedIsbn
        : isbn13
          ? isbn13To10(isbn13) ?? undefined
          : undefined;

  if (isbn13) result.isbn13 = isbn13;
  if (isbn10) result.isbn10 = isbn10;

  if (Object.keys(identifiers).length > 0) {
    result.identifiers = identifiers;
  }

  if (entry.url?.trim()) {
    result.externalUrl = entry.url.trim();
  } else if (olId) {
    result.externalUrl = `https://openlibrary.org/books/${olId}`;
  }

  const desc =
    extractTextValue(entry.notes) ?? entry.excerpts?.[0]?.text?.trim();
  if (desc) {
    result.description = desc;
  }

  const hasMeaningfulField = Boolean(
    result.title ||
      (result.authors && result.authors.length > 0) ||
      result.publisher ||
      result.pageCount ||
      (result.genres && result.genres.length > 0),
  );

  return hasMeaningfulField ? result : null;
}

export async function fetchOpenLibraryByIsbn(
  rawIsbn: string,
  options: OpenLibraryClientOptions = {},
): Promise<Partial<BookRecord> | null> {
  const isbn = normalizeIsbn(rawIsbn);
  if (!isbn) return null;

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8000;

  const { signal, cleanup } = createSignalWithTimeout(
    timeoutMs,
    options.signal,
  );

  try {
    const bibKey = `ISBN:${isbn}`;
    const dataUrl = `https://openlibrary.org/api/books?bibkeys=${encodeURIComponent(bibKey)}&format=json&jscmd=data`;
    const response = await fetchFn(dataUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });

    if (response.status === 429) {
      throw new RateLimitError(
        'Open Library rate limit exceeded',
        parseRetryAfterMs(response.headers.get('Retry-After')),
      );
    }

    if (response.ok) {
      const payload = (await response.json()) as Record<
        string,
        OpenLibraryBooksDataEntry | undefined
      >;
      const entry = payload[bibKey] ?? Object.values(payload)[0];
      if (entry) {
        const mapped = mapBooksApiEntry(entry, isbn);
        if (mapped) return mapped;
      }
    }

    // Fallback to direct Edition + Work + Author endpoints if api/books missed or returned empty
    const editionUrl = `https://openlibrary.org/isbn/${encodeURIComponent(isbn)}.json`;
    const editionResp = await fetchFn(editionUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal,
    });

    if (editionResp.status === 429) {
      throw new RateLimitError(
        'Open Library rate limit exceeded',
        parseRetryAfterMs(editionResp.headers.get('Retry-After')),
      );
    }

    if (!editionResp.ok) {
      return null;
    }

    const edition = (await editionResp.json()) as OpenLibraryEditionJson;
    const result: Partial<BookRecord> = {};
    const identifiers: Record<string, string> = {};

    const olId = extractOlId(edition.key);
    if (olId) {
      identifiers.openlibrary = olId;
      result.externalUrl = `https://openlibrary.org/books/${olId}`;
    } else {
      result.externalUrl = `https://openlibrary.org/isbn/${isbn}`;
    }

    if (edition.title?.trim()) {
      result.title = edition.title.trim();
    }
    if (edition.subtitle?.trim()) {
      result.subtitle = edition.subtitle.trim();
    }
    if (edition.publishers?.[0]?.trim()) {
      result.publisher = edition.publishers[0].trim();
    }
    if (edition.publish_date?.trim()) {
      result.publishedDate = edition.publish_date.trim();
    }
    if (
      typeof edition.number_of_pages === 'number' &&
      edition.number_of_pages > 0
    ) {
      result.pageCount = edition.number_of_pages;
    }

    const langKey = edition.languages?.[0]?.key;
    if (langKey) {
      const langCode = langKey.replace(/^\/?languages\//, '').trim();
      if (langCode) result.language = langCode;
    }

    const editionDesc = extractTextValue(edition.description);
    if (editionDesc) {
      result.description = editionDesc;
    }

    let subjects = Array.isArray(edition.subjects)
      ? edition.subjects.map((s) => s.trim()).filter(Boolean)
      : [];

    let authorKeys = Array.isArray(edition.authors)
      ? edition.authors
          .map((a) => a.key?.trim())
          .filter((k): k is string => Boolean(k))
      : [];

    const workKey = edition.works?.[0]?.key;
    if (workKey) {
      try {
        const workResp = await fetchFn(
          `https://openlibrary.org${workKey.startsWith('/') ? workKey : `/${workKey}`}.json`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal,
          },
        );
        if (workResp.ok) {
          const work = (await workResp.json()) as OpenLibraryWorkJson;
          if (!result.title && work.title?.trim()) {
            result.title = work.title.trim();
          }
          if (!result.subtitle && work.subtitle?.trim()) {
            result.subtitle = work.subtitle.trim();
          }
          if (!result.description) {
            const workDesc = extractTextValue(work.description);
            if (workDesc) result.description = workDesc;
          }
          if (subjects.length === 0 && Array.isArray(work.subjects)) {
            subjects = work.subjects.map((s) => s.trim()).filter(Boolean);
          }
          if (authorKeys.length === 0 && Array.isArray(work.authors)) {
            authorKeys = work.authors
              .map((a) => (a.author?.key ?? a.key)?.trim())
              .filter((k): k is string => Boolean(k));
          }
        }
      } catch {
        // Best-effort work enrichment
      }
    }

    if (authorKeys.length > 0) {
      const authorNames: string[] = [];
      for (const authorKey of authorKeys.slice(0, 5)) {
        try {
          const authorResp = await fetchFn(
            `https://openlibrary.org${authorKey.startsWith('/') ? authorKey : `/${authorKey}`}.json`,
            {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal,
            },
          );
          if (authorResp.ok) {
            const authorJson = (await authorResp.json()) as OpenLibraryAuthorJson;
            const name = (
              authorJson.name ?? authorJson.personal_name
            )?.trim();
            if (name) authorNames.push(name);
          }
        } catch {
          // Ignore individual author lookup errors
        }
      }
      if (authorNames.length > 0) {
        result.authors = authorNames;
      }
    }

    if (subjects.length > 0) {
      result.genres = subjects.slice(0, 12);
    }

    const isbn13 = edition.isbn_13?.[0]
      ? normalizeIsbn(edition.isbn_13[0])
      : isbn.length === 13
        ? isbn
        : isbn10To13(isbn) ?? undefined;
    const isbn10 = edition.isbn_10?.[0]
      ? normalizeIsbn(edition.isbn_10[0])
      : isbn.length === 10
        ? isbn
        : isbn13
          ? isbn13To10(isbn13) ?? undefined
          : undefined;

    if (isbn13) result.isbn13 = isbn13;
    if (isbn10) result.isbn10 = isbn10;

    if (Object.keys(identifiers).length > 0) {
      result.identifiers = identifiers;
    }

    const hasMeaningfulField = Boolean(
      result.title ||
        (result.authors && result.authors.length > 0) ||
        result.publisher ||
        result.pageCount ||
        (result.genres && result.genres.length > 0),
    );

    return hasMeaningfulField ? result : null;
  } catch (err) {
    if (err instanceof RateLimitError) {
      throw err;
    }
    return null;
  } finally {
    cleanup();
  }
}
