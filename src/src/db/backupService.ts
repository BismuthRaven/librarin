import JSZip from 'jszip';
import { getCatalogKind, type BookMedia, type BookRecord } from '../types/book';
import type { AppSettings } from '../types/settings';
import { getSettings, saveSettings } from './bookRepository';
import { db, type LibrarinDB } from './catalogDb';

export const BACKUP_SCHEMA_VERSION = 1;

const MEDIA_KINDS = [
  'coverImage',
  'coverThumb',
  'barcodeImage',
  'barcodeThumb',
  'blurbImage',
  'infoPageImage',
] as const;

type MediaKind = (typeof MEDIA_KINDS)[number];

interface BackupMediaEntry {
  path: string;
  type: string;
}

export interface BackupManifest {
  schemaVersion: number;
  exportedAt: string;
  settings?: AppSettings;
  books: BookRecord[];
  mediaIndex?: Record<string, Partial<Record<MediaKind, BackupMediaEntry>>>;
}

export type BackupProgressCallback = (done: number, total: number) => void;

export interface ImportBackupResult {
  imported: number;
  skipped: number;
}

function extensionFromMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  return 'bin';
}

function mimeFromExtension(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function validateManifest(raw: unknown): BackupManifest {
  if (!isPlainObject(raw)) {
    throw new Error('Backup manifest is not a valid JSON object.');
  }

  if (typeof raw.schemaVersion !== 'number') {
    throw new Error('Backup manifest is missing a valid schemaVersion.');
  }

  if (raw.schemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported backup schema version (${raw.schemaVersion}). Expected version ${BACKUP_SCHEMA_VERSION}.`,
    );
  }

  if (!Array.isArray(raw.books)) {
    throw new Error('Backup manifest is missing a valid books array.');
  }

  for (let i = 0; i < raw.books.length; i++) {
    const book = raw.books[i];
    if (
      !isPlainObject(book) ||
      typeof book.id !== 'string' ||
      !book.id.trim() ||
      typeof book.title !== 'string'
    ) {
      throw new Error(`Backup manifest contains an invalid book record at index ${i}.`);
    }
  }

  return raw as unknown as BackupManifest;
}

export async function exportFullBackupZip(
  onProgress?: BackupProgressCallback,
  database: LibrarinDB = db,
): Promise<Blob> {
  const [books, mediaRows, settings] = await Promise.all([
    database.books.toArray(),
    database.media.toArray(),
    getSettings(database),
  ]);

  const mediaByBookId = new Map<string, BookMedia>();
  for (const row of mediaRows) {
    mediaByBookId.set(row.bookId, row);
  }

  const totalSteps = books.length + 1;
  const zip = new JSZip();
  const mediaIndex: Record<string, Partial<Record<MediaKind, BackupMediaEntry>>> = {};

  for (let i = 0; i < books.length; i++) {
    const book = books[i]!;
    const media = mediaByBookId.get(book.id);

    if (media) {
      const bookMediaEntries: Partial<Record<MediaKind, BackupMediaEntry>> = {};

      for (const kind of MEDIA_KINDS) {
        const blob = media[kind];
        if (!blob) continue;

        const mime = blob.type || 'image/jpeg';
        const ext = extensionFromMime(mime);
        const filePath = `media/${book.id}/${kind}.${ext}`;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        zip.file(filePath, bytes);
        bookMediaEntries[kind] = { path: filePath, type: mime };
      }

      if (Object.keys(bookMediaEntries).length > 0) {
        mediaIndex[book.id] = bookMediaEntries;
      }
    }

    onProgress?.(i + 1, totalSteps);
  }

  const manifest: BackupManifest = {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    settings,
    books,
    mediaIndex,
  };

  zip.file('backup-manifest.json', JSON.stringify(manifest, null, 2));

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  onProgress?.(totalSteps, totalSteps);
  return zipBlob;
}

async function readBookMediaFromZip(
  zip: JSZip,
  bookId: string,
  manifestEntry?: Partial<Record<MediaKind, BackupMediaEntry>>,
): Promise<BookMedia | undefined> {
  const media: BookMedia = { bookId };
  let hasAny = false;

  if (manifestEntry) {
    for (const kind of MEDIA_KINDS) {
      const entry = manifestEntry[kind];
      if (!entry) continue;
      const zipFile = zip.file(entry.path);
      if (!zipFile) continue;
      const buffer = await zipFile.async('arraybuffer');
      media[kind] = new Blob([buffer], {
        type: entry.type || mimeFromExtension(entry.path),
      });
      hasAny = true;
    }
    return hasAny ? media : undefined;
  }

  // Fallback: scan media/<bookId>/<kind>.<ext> if mediaIndex is absent
  const prefix = `media/${bookId}/`;
  const matchingFiles = zip.file(
    new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  );

  for (const zipFile of matchingFiles) {
    const filename = zipFile.name.slice(prefix.length);
    const kindName = filename.split('.')[0] as MediaKind;
    if (!MEDIA_KINDS.includes(kindName)) continue;
    const buffer = await zipFile.async('arraybuffer');
    media[kindName] = new Blob([buffer], { type: mimeFromExtension(filename) });
    hasAny = true;
  }

  return hasAny ? media : undefined;
}

export async function importFullBackupZip(
  file: Blob,
  mode: 'merge' | 'replace',
  onProgress?: BackupProgressCallback,
  database: LibrarinDB = db,
): Promise<ImportBackupResult> {
  let zip: JSZip;
  try {
    const buffer = await file.arrayBuffer();
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error('The selected file is not a valid ZIP archive.');
  }

  const manifestFile = zip.file('backup-manifest.json');
  if (!manifestFile) {
    throw new Error('Invalid backup archive: missing backup-manifest.json.');
  }

  let parsedManifest: unknown;
  try {
    const text = await manifestFile.async('string');
    parsedManifest = JSON.parse(text);
  } catch {
    throw new Error('Invalid backup archive: backup-manifest.json is not valid JSON.');
  }

  const manifest = validateManifest(parsedManifest);
  const total = manifest.books.length;

  let existingIds = new Set<string>();
  let existingIsbn13 = new Set<string>();
  let existingIsbn10 = new Set<string>();

  if (mode === 'merge') {
    const existingBooks = await database.books.toArray();
    existingIds = new Set(existingBooks.map((b) => b.id));
    const existingIsbnBooks = existingBooks.filter((b) => getCatalogKind(b) === 'books');
    existingIsbn13 = new Set(
      existingIsbnBooks.map((b) => b.isbn13).filter((v): v is string => Boolean(v)),
    );
    existingIsbn10 = new Set(
      existingIsbnBooks.map((b) => b.isbn10).filter((v): v is string => Boolean(v)),
    );
  }

  const booksToPut: BookRecord[] = [];
  const mediaToPut: BookMedia[] = [];
  let imported = 0;
  let skipped = 0;

  for (let i = 0; i < manifest.books.length; i++) {
    const book = manifest.books[i]!;

    if (mode === 'merge') {
      const duplicateId = existingIds.has(book.id);
      const isBook = getCatalogKind(book) === 'books';
      const duplicateIsbn13 = isBook && book.isbn13 && existingIsbn13.has(book.isbn13);
      const duplicateIsbn10 = isBook && book.isbn10 && existingIsbn10.has(book.isbn10);

      if (duplicateId || duplicateIsbn13 || duplicateIsbn10) {
        skipped++;
        onProgress?.(i + 1, total);
        continue;
      }

      existingIds.add(book.id);
      if (isBook && book.isbn13) existingIsbn13.add(book.isbn13);
      if (isBook && book.isbn10) existingIsbn10.add(book.isbn10);
    }

    booksToPut.push(book);

    const media = await readBookMediaFromZip(
      zip,
      book.id,
      manifest.mediaIndex?.[book.id],
    );
    if (media) {
      mediaToPut.push(media);
    }

    imported++;
    onProgress?.(i + 1, total);
  }

  await database.transaction(
    'rw',
    database.books,
    database.media,
    database.settings,
    async () => {
      if (mode === 'replace') {
        await database.books.clear();
        await database.media.clear();
        if (manifest.settings && isPlainObject(manifest.settings)) {
          await saveSettings(manifest.settings, database);
        }
      }

      if (booksToPut.length > 0) {
        await database.books.bulkPut(booksToPut);
      }
      if (mediaToPut.length > 0) {
        await database.media.bulkPut(mediaToPut);
      }
    },
  );

  onProgress?.(total, total);
  return { imported, skipped };
}

export async function clearLocalCatalog(
  database: LibrarinDB = db,
): Promise<void> {
  await database.transaction('rw', database.books, database.media, async () => {
    await database.books.clear();
    await database.media.clear();
  });
}
