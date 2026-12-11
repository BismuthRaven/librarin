import 'fake-indexeddb/auto';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BarcodeFormat, type BookRecord } from '../../types/book';
import { createBook, getBookWithMedia, getSettings, listBooks, saveSettings } from '../bookRepository';
import {
  BACKUP_SCHEMA_VERSION,
  clearLocalCatalog,
  exportFullBackupZip,
  importFullBackupZip,
} from '../backupService';
import { LibrarinDB } from '../catalogDb';

async function readBlobBytes(blob: Blob | undefined): Promise<Uint8Array | null> {
  if (!blob) return null;
  return new Uint8Array(await blob.arrayBuffer());
}

describe('backupService', () => {
  let testDb: LibrarinDB;

  beforeEach(() => {
    testDb = new LibrarinDB(`LibrarinBackupTest_${crypto.randomUUID()}`);
  });

  afterEach(async () => {
    await testDb.delete();
  });

  it('round-trips books, music, media Blobs, and settings in replace mode', async () => {
    const coverBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const barcodeBytes = new Uint8Array([10, 20, 30, 40]);
    const blurbBytes = new Uint8Array([50, 60, 70]);

    await saveSettings(
      {
        audioChime: false,
        sharpnessThreshold: 145,
        autoAdvanceSeconds: 5,
        stickyLocation: 'Study - Top Shelf',
      },
      testDb,
    );

    const b1 = await createBook(
      {
        title: 'Dune',
        authors: ['Frank Herbert'],
        isbn13: '9780441172719',
        isbn10: '0441172717',
        barcodeText: '9780441172719',
        barcodeFormat: BarcodeFormat.EAN_13,
        location: 'Living Room',
        tags: ['sci-fi', 'classic'],
        enrichmentStatus: 'enriched',
      },
      {
        coverImage: new Blob([coverBytes], { type: 'image/jpeg' }),
        barcodeImage: new Blob([barcodeBytes], { type: 'image/png' }),
        blurbImage: new Blob([blurbBytes], { type: 'image/jpeg' }),
      },
      testDb,
    );

    const b2 = await createBook(
      {
        title: 'The Left Hand of Darkness',
        authors: ['Ursula K. Le Guin'],
        isbn13: '9780441478125',
        enrichmentStatus: 'manual',
      },
      undefined,
      testDb,
    );

    const music = await createBook({
      mediaType: 'music',
      title: 'Release',
      artistCredit: 'Artist',
      musicFormat: 'Cassette',
      barcodeText: '001234567890',
    }, { coverImage: new Blob([coverBytes], { type: 'image/jpeg' }) }, testDb);

    const zipBlob = await exportFullBackupZip(undefined, testDb);
    expect(zipBlob.size).toBeGreaterThan(0);

    // Clear DB and mutate settings to prove replace restores everything
    await clearLocalCatalog(testDb);
    await saveSettings({ audioChime: true, sharpnessThreshold: 80 }, testDb);
    expect(await listBooks({}, testDb)).toHaveLength(0);

    const result = await importFullBackupZip(zipBlob, 'replace', undefined, testDb);
    expect(result).toEqual({ imported: 3, skipped: 0 });

    const restoredBooks = await listBooks({ mediaType: 'books' }, testDb);
    expect(restoredBooks).toHaveLength(2);
    expect(await listBooks({ mediaType: 'music' }, testDb)).toEqual([music]);
    expect(await readBlobBytes((await getBookWithMedia(music.id, testDb))?.media?.coverImage)).toEqual(coverBytes);

    const restored1 = await getBookWithMedia(b1.id, testDb);
    expect(restored1?.book).toEqual(b1);
    expect(await readBlobBytes(restored1?.media?.coverImage)).toEqual(coverBytes);
    expect(await readBlobBytes(restored1?.media?.barcodeImage)).toEqual(barcodeBytes);
    expect(await readBlobBytes(restored1?.media?.blurbImage)).toEqual(blurbBytes);

    const restored2 = await getBookWithMedia(b2.id, testDb);
    expect(restored2?.book).toEqual(b2);
    expect(restored2?.media).toBeUndefined();

    const restoredSettings = await getSettings(testDb);
    expect(restoredSettings.audioChime).toBe(false);
    expect(restoredSettings.sharpnessThreshold).toBe(145);
    expect(restoredSettings.autoAdvanceSeconds).toBe(5);
    expect(restoredSettings.stickyLocation).toBe('Study - Top Shelf');
  });

  it('skips existing IDs and ISBNs in merge mode while importing new books', async () => {
    const existing = await createBook(
      {
        title: 'Existing Book',
        authors: ['Author A'],
        isbn13: '9780135957059',
      },
      {
        coverImage: new Blob([new Uint8Array([9, 8, 7])], { type: 'image/jpeg' }),
      },
      testDb,
    );

    // Build a backup archive containing:
    // 1. Same ID as existing
    // 2. Different ID but same ISBN-13 as existing
    // 3. Brand new book with media
    const brandNewBook: BookRecord = {
      id: 'brand-new-book-id',
      title: 'Brand New Book',
      authors: ['Author B'],
      isbn13: '9780201633610',
      genres: [],
      tags: ['imported'],
      identifiers: {},
      readStatus: 'Unread',
      copyCount: 1,
      enrichmentStatus: 'pending',
      userEditedFields: [],
      createdAt: '2026-02-01T10:00:00.000Z',
      updatedAt: '2026-02-01T10:00:00.000Z',
    };

    const duplicateIsbnBook: BookRecord = {
      ...brandNewBook,
      id: 'different-id-same-isbn',
      title: 'Duplicate ISBN Book',
      isbn13: existing.isbn13,
    };

    const zip = new JSZip();
    const newCoverBytes = new Uint8Array([42, 43, 44]);
    zip.file(`media/${brandNewBook.id}/coverImage.png`, newCoverBytes);
    zip.file(
      'backup-manifest.json',
      JSON.stringify({
        schemaVersion: BACKUP_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        books: [existing, duplicateIsbnBook, brandNewBook],
      }),
    );

    const zipBlob = await zip.generateAsync({ type: 'blob' });
    const result = await importFullBackupZip(zipBlob, 'merge', undefined, testDb);

    expect(result).toEqual({ imported: 1, skipped: 2 });

    const allBooks = await listBooks({}, testDb);
    expect(allBooks.map((b) => b.id).sort()).toEqual(
      [existing.id, brandNewBook.id].sort(),
    );

    const importedWithMedia = await getBookWithMedia(brandNewBook.id, testDb);
    expect(importedWithMedia?.book.title).toBe('Brand New Book');
    expect(await readBlobBytes(importedWithMedia?.media?.coverImage)).toEqual(
      newCoverBytes,
    );
  });

  it('merges by ISBN only for legacy and explicit Books, but still matches IDs across kinds', async () => {
    const existingMusic = await createBook({
      title: 'Existing release', mediaType: 'music', isbn13: '9780135957059',
    }, undefined, testDb);
    const legacyBook = { ...existingMusic, id: 'legacy-book', title: 'Legacy book', mediaType: undefined };
    const explicitBook = { ...legacyBook, id: 'same-isbn-book', mediaType: 'books' };
    const music = { ...existingMusic, id: 'another-release' };
    const idConflict = { ...legacyBook, id: existingMusic.id, isbn13: undefined };
    const zipBlob = await new JSZip()
      .file('backup-manifest.json', JSON.stringify({
        schemaVersion: BACKUP_SCHEMA_VERSION,
        books: [legacyBook, explicitBook, music, idConflict],
      }))
      .generateAsync({ type: 'blob' });

    expect(await importFullBackupZip(zipBlob, 'merge', undefined, testDb)).toEqual({ imported: 2, skipped: 2 });
    expect(await listBooks({ mediaType: 'books' }, testDb)).toEqual([legacyBook]);
    expect((await listBooks({ mediaType: 'music' }, testDb)).map((b) => b.id).sort())
      .toEqual([existingMusic.id, music.id].sort());
  });

  it('rejects malformed or unsupported backup archives with clear errors', async () => {
    const notAZip = new Blob(['not a zip file'], { type: 'text/plain' });
    await expect(
      importFullBackupZip(notAZip, 'merge', undefined, testDb),
    ).rejects.toThrow(/valid ZIP archive/i);

    const missingManifestZip = await new JSZip()
      .file('hello.txt', 'world')
      .generateAsync({ type: 'blob' });
    await expect(
      importFullBackupZip(missingManifestZip, 'merge', undefined, testDb),
    ).rejects.toThrow(/missing backup-manifest\.json/i);

    const badVersionZip = await new JSZip()
      .file(
        'backup-manifest.json',
        JSON.stringify({ schemaVersion: 99, books: [] }),
      )
      .generateAsync({ type: 'blob' });
    await expect(
      importFullBackupZip(badVersionZip, 'replace', undefined, testDb),
    ).rejects.toThrow(/Unsupported backup schema version/i);
  });
});
