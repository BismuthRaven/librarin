import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BarcodeFormat } from '../../types/book';
import { DEFAULT_SETTINGS, type AppSettings } from '../../types/settings';
import { LibrarinDB } from '../catalogDb';
import {
  bulkUpdateBooks,
  clearBookMedia,
  createBook,
  deleteBooks,
  findDuplicatesByIsbnOrBarcode,
  getBookWithMedia,
  getPendingEnrichmentBooks,
  getSettings,
  listBooks,
  saveSettings,
  updateBook,
} from '../bookRepository';

describe('bookRepository', () => {
  let testDb: LibrarinDB;

  beforeEach(() => {
    testDb = new LibrarinDB(`LibrarinTest_${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await testDb.delete();
  });

  it('creates, reads, updates, and deletes books with separate media Blobs', async () => {
    const coverBlob = new Blob(['cover-bytes'], { type: 'image/jpeg' });
    const barcodeBlob = new Blob(['barcode-bytes'], { type: 'image/png' });

    const created = await createBook(
      {
        title: 'The Pragmatic Programmer',
        authors: ['David Thomas', 'Andrew Hunt'],
        isbn13: '978-0-13-595705-9',
        isbn10: '0-13-595705-2',
        barcodeText: '9780135957059',
        barcodeFormat: BarcodeFormat.EAN_13,
        location: 'Office - Shelf 1',
        tags: ['programming', 'craft'],
      },
      { coverImage: coverBlob, barcodeImage: barcodeBlob },
      testDb,
    );

    expect(created.isbn13).toBe('9780135957059');
    expect(created.copyCount).toBe(1);
    expect(created.readStatus).toBe('Unread');

    const loaded = await getBookWithMedia(created.id, testDb);
    expect(loaded?.book.title).toBe('The Pragmatic Programmer');
    expect(loaded?.media?.coverImage).toBeDefined();
    expect(loaded?.media?.barcodeImage).toBeDefined();

    const updated = await updateBook(
      created.id,
      { title: 'The Pragmatic Programmer (20th Anniversary)', readStatus: 'Read' },
      { markUserEdited: true },
      testDb,
    );

    expect(updated?.title).toBe('The Pragmatic Programmer (20th Anniversary)');
    expect(updated?.userEditedFields).toEqual(
      expect.arrayContaining(['title', 'readStatus']),
    );

    await deleteBooks([created.id], testDb);
    expect(await getBookWithMedia(created.id, testDb)).toBeUndefined();
    expect(await testDb.media.get(created.id)).toBeUndefined();
  });

  it('detects duplicates by ISBN-13, ISBN-10, or barcodeText', async () => {
    const book = await createBook(
      {
        title: 'Dune',
        authors: ['Frank Herbert'],
        isbn13: '9780441172719',
        isbn10: '0441172717',
        barcodeText: '9780441172719',
        barcodeFormat: BarcodeFormat.EAN_13,
      },
      undefined,
      testDb,
    );

    expect(
      (await findDuplicatesByIsbnOrBarcode({ isbn13: '978-0-441-17271-9' }, testDb)).map(
        (b) => b.id,
      ),
    ).toEqual([book.id]);

    expect(
      (await findDuplicatesByIsbnOrBarcode({ isbn10: '0441172717' }, testDb)).map(
        (b) => b.id,
      ),
    ).toEqual([book.id]);

    expect(
      (await findDuplicatesByIsbnOrBarcode({ barcodeText: '9780441172719' }, testDb)).map(
        (b) => b.id,
      ),
    ).toEqual([book.id]);

    expect(
      await findDuplicatesByIsbnOrBarcode({ isbn13: '9780000000002' }, testDb),
    ).toEqual([]);
  });

  it('filters catalog, queries pending enrichment, and bulk updates books', async () => {
    const b1 = await createBook(
      {
        title: 'Clean Code',
        authors: ['Robert C. Martin'],
        location: 'Office',
        tags: ['dev'],
        enrichmentStatus: 'pending',
      },
      undefined,
      testDb,
    );
    const b2 = await createBook(
      {
        title: 'Designing Data-Intensive Applications',
        authors: ['Martin Kleppmann'],
        location: 'Living Room',
        tags: ['distributed', 'dev'],
        enrichmentStatus: 'enriched',
        readStatus: 'Reading',
      },
      undefined,
      testDb,
    );

    const searchHits = await listBooks({ search: 'kleppmann' }, testDb);
    expect(searchHits.map((b) => b.id)).toEqual([b2.id]);

    const tagHits = await listBooks({ tag: 'dev' }, testDb);
    expect(tagHits.length).toBe(2);

    const pending = await getPendingEnrichmentBooks(testDb);
    expect(pending.map((b) => b.id)).toEqual([b1.id]);

    const updatedCount = await bulkUpdateBooks(
      [b1.id, b2.id],
      { location: 'Archive Box 3' },
      testDb,
    );
    expect(updatedCount).toBe(2);

    const archived = await listBooks({ location: 'Archive Box 3' }, testDb);
    expect(archived.length).toBe(2);
  });

  it('scopes catalog search, duplicate checks, and pending enrichment by media kind', async () => {
    const barcodeText = '004411727190';
    const legacy = await createBook(
      { title: 'Shared Title', isbn10: '0441172717', barcodeText },
      undefined,
      testDb,
    );
    const explicit = await createBook({ title: 'Explicit Book', mediaType: 'books' }, undefined, testDb);
    const music = await createBook({
      title: 'Shared Title',
      mediaType: 'music',
      artistCredit: 'Example Artist',
      musicFormat: 'Vinyl',
      publishedDate: '1999-09-01',
      isbn10: legacy.isbn10,
      barcodeText,
    }, undefined, testDb);

    expect(music.enrichmentStatus).toBe('manual');
    expect((await listBooks({ mediaType: 'books' }, testDb)).map((b) => b.id))
      .toEqual(expect.arrayContaining([legacy.id, explicit.id]));
    expect(await listBooks({ mediaType: 'music', search: '  EXAMPLE ARTIST ' }, testDb)).toEqual([music]);
    expect(await listBooks({ mediaType: 'music', search: 'vinyl' }, testDb)).toEqual([music]);
    expect(await listBooks({ mediaType: 'music', search: '1999-09' }, testDb)).toEqual([music]);
    expect(await listBooks({ mediaType: 'books', search: 'example artist' }, testDb)).toEqual([]);
    expect(await findDuplicatesByIsbnOrBarcode({ barcodeText }, testDb)).toEqual([legacy]);
    expect(await findDuplicatesByIsbnOrBarcode({ barcodeText }, testDb, 'music')).toEqual([music]);
    expect(await findDuplicatesByIsbnOrBarcode({ barcodeText: `0${barcodeText}` }, testDb, 'music')).toEqual([music]);
    expect(await findDuplicatesByIsbnOrBarcode({ barcodeText: `0${barcodeText}` }, testDb, 'books')).toEqual([]);
    expect(await findDuplicatesByIsbnOrBarcode({ isbn10: legacy.isbn10 }, testDb, 'music')).toEqual([]);

    await updateBook(music.id, { enrichmentStatus: 'pending' }, {}, testDb);
    expect((await getPendingEnrichmentBooks(testDb)).map((b) => b.id).sort())
      .toEqual([legacy.id, explicit.id].sort());
  });

  it('limits batch inventory updates and media deletion to the requested catalog kind', async () => {
    const media = { coverImage: new Blob(['cover']) };
    const book = await createBook({ title: 'Book', location: 'Bookshelf' }, media, testDb);
    const music = await createBook({ title: 'Release', mediaType: 'music' }, media, testDb);
    const ids = [book.id, music.id];

    expect(await bulkUpdateBooks(ids, { location: 'Record Bin' }, testDb, 'music')).toBe(1);
    expect(await updateBook(book.id, { tags: ['records'] }, { mediaType: 'music' }, testDb)).toBeUndefined();
    expect(await updateBook(music.id, { tags: ['records'] }, { mediaType: 'music' }, testDb)).toMatchObject({
      location: 'Record Bin', tags: ['records'],
    });

    await deleteBooks(ids, testDb, 'music');
    expect(await getBookWithMedia(music.id, testDb)).toBeUndefined();
    expect(await testDb.media.get(music.id)).toBeUndefined();
    expect(await getBookWithMedia(book.id, testDb)).toMatchObject({ book, media: { bookId: book.id } });
  });

  it('persists provider IDs, explicit draft field locks, and staged music artwork', async () => {
    const music = await createBook({
      title: 'Release', mediaType: 'music', barcodeText: '012345678905', userEditedFields: ['title'],
    }, { barcodeImage: new Blob(['barcode']) }, testDb);

    await updateBook(music.id, {
      identifiers: { musicbrainz: 'release-id' }, musicFormat: 'CD', userEditedFields: ['artistCredit'],
    }, { mediaType: 'music', media: { coverImage: new Blob(['artwork']) } }, testDb);
    const loaded = await getBookWithMedia(music.id, testDb);
    expect(loaded?.book).toMatchObject({
      barcodeText: '012345678905', identifiers: { musicbrainz: 'release-id' }, musicFormat: 'CD',
      userEditedFields: ['title', 'artistCredit'],
    });
    expect(await loaded?.media?.coverImage?.text()).toBe('artwork');
    expect(await loaded?.media?.barcodeImage?.text()).toBe('barcode');
  });

  it('clears a single media slot without disturbing the rest of the record', async () => {
    const cover = new Blob(['cover'], { type: 'image/jpeg' });
    const barcode = new Blob(['barcode'], { type: 'image/png' });

    const book = await createBook(
      { title: 'Slot Cleanup', barcodeText: '9780306406157' },
      { coverImage: cover, coverThumb: cover, barcodeImage: barcode, barcodeThumb: barcode },
      testDb,
    );

    await clearBookMedia(book.id, ['barcodeImage', 'barcodeThumb'], testDb);

    const loaded = await getBookWithMedia(book.id, testDb);
    expect(loaded?.book.barcodeText).toBe('9780306406157');
    expect(loaded?.media?.barcodeImage).toBeUndefined();
    expect(loaded?.media?.barcodeThumb).toBeUndefined();
    expect(loaded?.media?.coverImage).toBeDefined();
  });

  it('generates distinct ids when a manual draft carries an empty id', async () => {
    const first = await createBook({ id: '', title: 'First Manual Book' }, undefined, testDb);
    const second = await createBook({ id: '  ', title: 'Second Manual Book' }, undefined, testDb);

    expect(first.id).not.toBe('');
    expect(second.id).not.toBe('');
    expect(first.id).not.toBe(second.id);
    expect((await listBooks({}, testDb)).length).toBe(2);
  });

  it('persists and merges app settings', async () => {
    const initial = await getSettings(testDb);
    expect(initial).toEqual(DEFAULT_SETTINGS);

    const saved = await saveSettings(
      {
        audioChime: false,
        stickyLocation: 'Bedroom Shelf',
        enabledProviders: { openLibrary: true, googleBooks: false, customApi: false },
      },
      testDb,
    );
    expect(saved.audioChime).toBe(false);
    expect(saved.stickyLocation).toBe('Bedroom Shelf');
    expect(saved.enabledProviders.googleBooks).toBe(false);

    const reloaded = await getSettings(testDb);
    expect(reloaded.stickyLocation).toBe('Bedroom Shelf');
  });

  it('migrates legacy proxy/API settings to customApiUrl', async () => {
    await testDb.settings.put({
      key: 'app_settings',
      value: {
        ...DEFAULT_SETTINGS,
        goodreadsProxyUrl: 'https://old-proxy.example.test/metadata',
      } as AppSettings,
    });

    const migrated = await getSettings(testDb);
    expect(migrated.customApiUrl).toBe('https://old-proxy.example.test/metadata');
    expect(migrated.customApiKey).toBeUndefined();
    expect(migrated).not.toHaveProperty('goodreadsProxyUrl');

    // An explicitly set customApiUrl wins over the legacy value
    await saveSettings({ customApiUrl: 'https://new-api.example.test' }, testDb);
    const updated = await getSettings(testDb);
    expect(updated.customApiUrl).toBe('https://new-api.example.test');
  });
});
