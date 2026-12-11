import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBook, getBookWithMedia } from '../../db/bookRepository';
import { LibrarinDB } from '../../db/catalogDb';
import type { BookRecord } from '../../types/book';
import { DEFAULT_SETTINGS, type AppSettings } from '../../types/settings';
import {
  enrichBook,
  enrichBooksBatch,
  enrichPendingBatch,
} from '../enrichmentService';
import { fetchGoogleBooks } from '../googleBooksClient';
import {
  buildCustomApiUrl,
  fetchMetadataViaCustomApi,
} from '../customApiClient';
import { buildOpenLibrarySearchUrl } from '../openLibraryClient';
import { fetchOpenLibraryByIsbn } from '../openLibraryClient';

function makeBookRecord(overrides: Partial<BookRecord> = {}): BookRecord {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    isbn13: '9780135957059',
    isbn10: '0135957052',
    title: '',
    authors: [],
    genres: [],
    tags: [],
    identifiers: {},
    readStatus: 'Unread',
    copyCount: 1,
    enrichmentStatus: 'pending',
    userEditedFields: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...(headers ?? {}),
    },
  });
}

describe('enrichment clients & enrichmentService', () => {
  let testDb: LibrarinDB;

  beforeEach(() => {
    testDb = new LibrarinDB(`EnrichmentTest_${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await testDb.delete();
    vi.restoreAllMocks();
  });

  it('skips Music in both direct and batch book enrichment', async () => {
    const music = await createBook(makeBookRecord({ mediaType: 'music', title: 'Release' }), undefined, testDb);
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await enrichBook(music, DEFAULT_SETTINGS, { fetchImpl, isOnline: () => false })).toEqual({
      status: music.enrichmentStatus, fields: {}, book: music,
    });
    expect(await enrichBooksBatch([music], undefined, undefined, {
      database: testDb, settings: DEFAULT_SETTINGS, fetchImpl,
    })).toMatchObject({ total: 0, processed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect((await getBookWithMedia(music.id, testDb))?.book).toEqual(music);
  });

  it('builds a zero-network Open Library search URL and fetches via custom API with graceful fallback', async () => {
    expect(buildOpenLibrarySearchUrl('9780135957059')).toBe(
      'https://openlibrary.org/search?q=9780135957059',
    );
    expect(buildOpenLibrarySearchUrl('The Left Hand of Darkness')).toBe(
      'https://openlibrary.org/search?q=The%20Left%20Hand%20of%20Darkness',
    );
    expect(buildCustomApiUrl('https://api.example.test/', 'v1/metadata')).toBe(
      'https://api.example.test/v1/metadata',
    );

    const mockFetch = vi.fn(async () =>
      jsonResponse({
        rating: 4.35,
        ratingCount: 41200,
        url: 'https://catalog.example.test/book/4099',
        sourceId: '4099',
      }),
    );

    const okResult = await fetchMetadataViaCustomApi(
      '978-0-13-595705-9',
      'https://api.example.test',
      'test-key-123',
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [requestedUrl, requestInit] = mockFetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(requestedUrl).toBe(
      'https://api.example.test/v1/metadata?isbn=9780135957059',
    );
    expect(requestInit.headers).toMatchObject({
      'X-Librarin-Key': 'test-key-123',
    });
    expect(okResult).toEqual({
      ratingExternal: 4.35,
      ratingCount: 41200,
      ratingSource: 'custom_api',
      externalUrl: 'https://catalog.example.test/book/4099',
      identifiers: { source: '4099' },
    });

    // Silent fallback on 500 or network error
    const failingFetch = vi.fn(async () => new Response('Error', { status: 503 }));
    const failedResult = await fetchMetadataViaCustomApi(
      '9780135957059',
      'https://api.example.test',
      undefined,
      { fetchImpl: failingFetch as unknown as typeof fetch },
    );
    expect(failedResult).toBeNull();
  });

  it('maps Open Library api/books and Edition+Work+Author fallback responses', async () => {
    const apiBooksFetch = vi.fn(async () =>
      jsonResponse({
        'ISBN:9780135957059': {
          title: 'The Pragmatic Programmer',
          subtitle: 'Your Journey to Mastery',
          authors: [{ name: 'David Thomas' }, { name: 'Andrew Hunt' }],
          publishers: [{ name: 'Addison-Wesley Professional' }],
          publish_date: '2019-09-13',
          number_of_pages: 352,
          subjects: [{ name: 'Computer programming' }, { name: 'Software engineering' }],
          identifiers: {
            openlibrary: ['OL27318745M'],
            isbn_13: ['9780135957059'],
            isbn_10: ['0135957052'],
          },
          url: 'https://openlibrary.org/books/OL27318745M/The_Pragmatic_Programmer',
        },
      }),
    );

    const mapped = await fetchOpenLibraryByIsbn('978-0-13-595705-9', {
      fetchImpl: apiBooksFetch as unknown as typeof fetch,
    });

    expect(mapped).toEqual({
      title: 'The Pragmatic Programmer',
      subtitle: 'Your Journey to Mastery',
      authors: ['David Thomas', 'Andrew Hunt'],
      publisher: 'Addison-Wesley Professional',
      publishedDate: '2019-09-13',
      pageCount: 352,
      genres: ['Computer programming', 'Software engineering'],
      isbn13: '9780135957059',
      isbn10: '0135957052',
      identifiers: { openlibrary: 'OL27318745M' },
      externalUrl: 'https://openlibrary.org/books/OL27318745M/The_Pragmatic_Programmer',
    });

    // Test fallback to /isbn/{isbn}.json + work + author when api/books returns empty {}
    const fallbackFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/books')) {
        return jsonResponse({});
      }
      if (url.includes('/isbn/9780441172719.json')) {
        return jsonResponse({
          key: '/books/OL12345M',
          title: 'Dune',
          publishers: ['Ace Books'],
          publish_date: '1990',
          number_of_pages: 535,
          works: [{ key: '/works/OL893415W' }],
          authors: [{ key: '/authors/OL79034A' }],
        });
      }
      if (url.includes('/works/OL893415W.json')) {
        return jsonResponse({
          description: { value: 'Arrakis desert planet epic.' },
          subjects: ['Science Fiction', 'Dune series'],
        });
      }
      if (url.includes('/authors/OL79034A.json')) {
        return jsonResponse({ name: 'Frank Herbert' });
      }
      return new Response('Not Found', { status: 404 });
    });

    const fallbackMapped = await fetchOpenLibraryByIsbn('9780441172719', {
      fetchImpl: fallbackFetch as unknown as typeof fetch,
    });

    expect(fallbackMapped?.title).toBe('Dune');
    expect(fallbackMapped?.authors).toEqual(['Frank Herbert']);
    expect(fallbackMapped?.description).toBe('Arrakis desert planet epic.');
    expect(fallbackMapped?.genres).toEqual(['Science Fiction', 'Dune series']);
    expect(fallbackMapped?.identifiers?.openlibrary).toBe('OL12345M');
  });

  it('maps Google Books volume responses by ISBN and title+author fallback', async () => {
    const mockFetch = vi.fn(async () =>
      jsonResponse({
        totalItems: 1,
        items: [
          {
            id: 'gb_vol_123',
            volumeInfo: {
              title: 'The Pragmatic Programmer',
              authors: ['David Thomas', 'Andrew Hunt'],
              publisher: 'Addison-Wesley',
              publishedDate: '2019-09-13',
              description: 'Classic software craftsmanship guide.',
              pageCount: 352,
              categories: ['Computers / Software Development & Engineering'],
              averageRating: 4.7,
              ratingsCount: 280,
              language: 'en',
              industryIdentifiers: [
                { type: 'ISBN_13', identifier: '9780135957059' },
                { type: 'ISBN_10', identifier: '0135957052' },
              ],
              canonicalVolumeLink: 'https://books.google.com/books?id=gb_vol_123',
            },
          },
        ],
      }),
    );

    const res = await fetchGoogleBooks(
      { isbn: '9780135957059' },
      { fetchImpl: mockFetch as unknown as typeof fetch },
    );

    expect(res).toEqual({
      title: 'The Pragmatic Programmer',
      authors: ['David Thomas', 'Andrew Hunt'],
      publisher: 'Addison-Wesley',
      publishedDate: '2019-09-13',
      description: 'Classic software craftsmanship guide.',
      pageCount: 352,
      genres: ['Computers / Software Development & Engineering'],
      ratingExternal: 4.7,
      ratingCount: 280,
      ratingSource: 'google_books',
      language: 'en',
      isbn13: '9780135957059',
      isbn10: '0135957052',
      externalUrl: 'https://books.google.com/books?id=gb_vol_123',
      identifiers: { google: 'gb_vol_123' },
    });
  });

  it('returns status pending immediately without calling fetch when offline', async () => {
    const mockFetch = vi.fn();
    const book = makeBookRecord();

    const res = await enrichBook(book, DEFAULT_SETTINGS, {
      isOnline: () => false,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(res.status).toBe('pending');
    expect(res.fields).toEqual({});
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('merges Open Library -> Google Books -> custom API in priority order while preserving userEditedFields', async () => {
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('openlibrary.org')) {
        return jsonResponse({
          'ISBN:9780135957059': {
            title: 'The Pragmatic Programmer (OpenLibrary)',
            subtitle: '20th Anniversary Edition',
            authors: [{ name: 'David Thomas' }, { name: 'Andrew Hunt' }],
            publishers: [{ name: 'Addison-Wesley' }],
            publish_date: '2019',
            number_of_pages: 352,
            subjects: [{ name: 'Programming' }],
            identifiers: { openlibrary: ['OL27318745M'] },
          },
        });
      }
      if (url.includes('googleapis.com/books')) {
        return jsonResponse({
          items: [
            {
              id: 'gb_999',
              volumeInfo: {
                title: 'The Pragmatic Programmer (Google)',
                description: 'Detailed blurb from Google Books.',
                categories: ['Software Engineering', 'Programming'],
                language: 'en',
                averageRating: 4.5,
                ratingsCount: 150,
              },
            },
          ],
        });
      }
      if (url.includes('custom-api.local')) {
        return jsonResponse({
          rating: 4.38,
          ratingCount: 25400,
          url: 'https://catalog.example.test/book/4099',
          sourceId: '4099',
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const book = makeBookRecord({
      title: 'My Custom Hand-Edited Title',
      publisher: 'Custom Publisher',
      userEditedFields: ['title', 'publisher'],
    });

    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      enabledProviders: {
        openLibrary: true,
        googleBooks: true,
        customApi: true,
      },
      customApiUrl: 'https://custom-api.local',
      customApiKey: 'test-key-123',
    };

    const res = await enrichBook(book, settings, {
      isOnline: () => true,
      fetchImpl: mockFetch as unknown as typeof fetch,
    });

    expect(res.status).toBe('enriched');
    // User-edited fields must NOT be in fields patch or overwritten on book
    expect(res.fields.title).toBeUndefined();
    expect(res.fields.publisher).toBeUndefined();
    expect(res.book.title).toBe('My Custom Hand-Edited Title');
    expect(res.book.publisher).toBe('Custom Publisher');

    // Non-edited fields populated from Open Library first, supplemented by Google Books & the custom API
    expect(res.book.subtitle).toBe('20th Anniversary Edition');
    expect(res.book.authors).toEqual(['David Thomas', 'Andrew Hunt']);
    expect(res.book.publishedDate).toBe('2019');
    expect(res.book.pageCount).toBe(352);
    expect(res.book.description).toBe('Detailed blurb from Google Books.');
    expect(res.book.language).toBe('en');
    expect(res.book.genres).toEqual(['Programming', 'Software Engineering']);
    // Custom API rating overrides Google Books rating when enabled
    expect(res.book.ratingExternal).toBe(4.38);
    expect(res.book.ratingCount).toBe(25400);
    expect(res.book.ratingSource).toBe('custom_api');
    expect(res.book.externalUrl).toBe('https://catalog.example.test/book/4099');
    expect(res.book.identifiers).toEqual({
      openlibrary: 'OL27318745M',
      google: 'gb_999',
      source: '4099',
    });
  });

  it('processes offline pending queue with rate limiting and exponential backoff on HTTP 429', async () => {
    const book1 = await createBook(
      {
        title: '',
        isbn13: '9780135957059',
        enrichmentStatus: 'pending',
      },
      undefined,
      testDb,
    );
    const book2 = await createBook(
      {
        title: 'User Custom Title',
        isbn13: '9780441172719',
        userEditedFields: ['title'],
        enrichmentStatus: 'pending',
      },
      undefined,
      testDb,
    );

    let book1Attempts = 0;
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('9780135957059')) {
        if (url.includes('openlibrary.org')) {
          book1Attempts += 1;
          if (book1Attempts === 1) {
            return new Response('Too Many Requests', { status: 429 });
          }
          return jsonResponse({
            'ISBN:9780135957059': {
              title: 'The Pragmatic Programmer',
              authors: [{ name: 'David Thomas' }],
              publishers: [{ name: 'Addison-Wesley' }],
              publish_date: '2019',
              number_of_pages: 352,
            },
          });
        }
        if (url.includes('googleapis.com')) {
          return jsonResponse({
            items: [
              {
                id: 'gb_1',
                volumeInfo: {
                  description: 'Pragmatic blurb.',
                  averageRating: 4.8,
                  ratingsCount: 500,
                },
              },
            ],
          });
        }
      }

      if (url.includes('9780441172719')) {
        if (url.includes('openlibrary.org')) {
          return jsonResponse({
            'ISBN:9780441172719': {
              title: 'Dune (API)',
              authors: [{ name: 'Frank Herbert' }],
              publishers: [{ name: 'Ace' }],
              publish_date: '1965',
              number_of_pages: 412,
            },
          });
        }
        if (url.includes('googleapis.com')) {
          return jsonResponse({
            items: [
              {
                id: 'gb_2',
                volumeInfo: {
                  description: 'Dune blurb.',
                  categories: ['Sci-Fi'],
                },
              },
            ],
          });
        }
      }

      return jsonResponse({});
    });

    const progressEvents: Array<{ done: number; total: number; title: string }> = [];

    const summary = await enrichPendingBatch(
      (done, total, currentTitle) => {
        progressEvents.push({ done, total, title: currentTitle });
      },
      undefined,
      {
        database: testDb,
        settings: DEFAULT_SETTINGS,
        delayMs: 5,
        baseBackoffMs: 10,
        maxRetries: 2,
        isOnline: () => true,
        fetchImpl: mockFetch as unknown as typeof fetch,
      },
    );

    expect(book1Attempts).toBe(2); // Retried after first 429
    expect(summary.total).toBe(2);
    expect(summary.processed).toBe(2);
    expect(summary.enriched).toBe(2);
    expect(progressEvents.length).toBeGreaterThanOrEqual(4);

    const updated1 = await getBookWithMedia(book1.id, testDb);
    expect(updated1?.book.title).toBe('The Pragmatic Programmer');
    expect(updated1?.book.description).toBe('Pragmatic blurb.');
    expect(updated1?.book.ratingExternal).toBe(4.8);
    expect(updated1?.book.enrichmentStatus).toBe('enriched');

    const updated2 = await getBookWithMedia(book2.id, testDb);
    expect(updated2?.book.title).toBe('User Custom Title'); // Preserved!
    expect(updated2?.book.authors).toEqual(['Frank Herbert']);
    expect(updated2?.book.enrichmentStatus).toBe('enriched');
  });

  it('propagates RateLimitError.retryAfterMs from enrichBook and honors it in enrichBooksBatch', async () => {
    const book = await createBook(
      {
        title: '',
        isbn13: '9780135957059',
        enrichmentStatus: 'enriched',
      },
      undefined,
      testDb,
    );

    const rateLimitOnlyFetch = vi.fn(async () =>
      new Response('Too Many Requests', {
        status: 429,
        headers: { 'Retry-After': '0.05' },
      }),
    );

    const singleRes = await enrichBook(book, DEFAULT_SETTINGS, {
      isOnline: () => true,
      fetchImpl: rateLimitOnlyFetch as unknown as typeof fetch,
    });
    expect(singleRes.rateLimited).toBe(true);
    expect(singleRes.retryAfterMs).toBe(50);

    let olCalls = 0;
    const batchFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('openlibrary.org')) {
        olCalls += 1;
        if (olCalls === 1) {
          return new Response('Too Many Requests', {
            status: 429,
            headers: { 'Retry-After': '0.04' },
          });
        }
        return jsonResponse({
          'ISBN:9780135957059': {
            title: 'The Pragmatic Programmer',
            authors: [{ name: 'David Thomas' }],
            publishers: [{ name: 'Addison-Wesley' }],
          },
        });
      }
      return jsonResponse({});
    });

    const startMs = Date.now();
    const summary = await enrichBooksBatch([book], undefined, undefined, {
      database: testDb,
      settings: DEFAULT_SETTINGS,
      delayMs: 0,
      baseBackoffMs: 5,
      maxRetries: 2,
      isOnline: () => true,
      fetchImpl: batchFetch as unknown as typeof fetch,
    });
    const elapsedMs = Date.now() - startMs;

    expect(olCalls).toBe(2);
    expect(summary.processed).toBe(1);
    expect(summary.enriched).toBe(1);
    expect(elapsedMs).toBeGreaterThanOrEqual(30);
  });
});
