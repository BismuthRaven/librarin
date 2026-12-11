import { getCatalogKind, type BookRecord, type CatalogKind } from '../types/book';

export interface ExportColumnDef {
  id: string;
  header: string;
  defaultEnabled: boolean;
  width?: number;
  wrapText?: boolean;
  getValue: (book: BookRecord) => string | number | undefined;
}

function joinList(items: string[] | undefined): string {
  return items && items.length > 0 ? items.join(', ') : '';
}

function formatIdentifiers(identifiers: Record<string, string> | undefined): string {
  if (!identifiers) return '';
  const entries = Object.entries(identifiers).filter(([, v]) => Boolean(v));
  return entries.map(([k, v]) => `${k}:${v}`).join('; ');
}

const TITLE_COLUMN: ExportColumnDef = {
  id: 'title',
  header: 'Title',
  defaultEnabled: true,
  width: 32,
  wrapText: true,
  getValue: (b) => b.title,
};

const BARCODE_COLUMN: ExportColumnDef = {
  id: 'barcodeText',
  header: 'Barcode',
  defaultEnabled: false,
  width: 16,
  getValue: (b) => b.barcodeText,
};

const DATE_COLUMN: ExportColumnDef = {
  id: 'publishedDate',
  header: 'Published Date',
  defaultEnabled: true,
  width: 14,
  getValue: (b) => b.publishedDate,
};

export const EXPORT_COLUMNS: ExportColumnDef[] = [
  TITLE_COLUMN,
  {
    id: 'subtitle',
    header: 'Subtitle',
    defaultEnabled: true,
    width: 26,
    wrapText: true,
    getValue: (b) => b.subtitle,
  },
  {
    id: 'authors',
    header: 'Authors',
    defaultEnabled: true,
    width: 26,
    wrapText: true,
    getValue: (b) => joinList(b.authors),
  },
  {
    id: 'series',
    header: 'Series',
    defaultEnabled: true,
    width: 22,
    getValue: (b) => b.series,
  },
  {
    id: 'seriesIndex',
    header: 'Series #',
    defaultEnabled: true,
    width: 10,
    getValue: (b) => b.seriesIndex,
  },
  {
    id: 'isbn13',
    header: 'ISBN-13',
    defaultEnabled: true,
    width: 16,
    getValue: (b) => b.isbn13,
  },
  {
    id: 'isbn10',
    header: 'ISBN-10',
    defaultEnabled: true,
    width: 14,
    getValue: (b) => b.isbn10,
  },
  BARCODE_COLUMN,
  {
    id: 'barcodeFormat',
    header: 'Barcode Format',
    defaultEnabled: false,
    width: 15,
    getValue: (b) => b.barcodeFormat,
  },
  {
    id: 'publisher',
    header: 'Publisher',
    defaultEnabled: true,
    width: 22,
    getValue: (b) => b.publisher,
  },
  DATE_COLUMN,
  {
    id: 'edition',
    header: 'Edition',
    defaultEnabled: false,
    width: 16,
    getValue: (b) => b.edition,
  },
  {
    id: 'language',
    header: 'Language',
    defaultEnabled: false,
    width: 11,
    getValue: (b) => b.language,
  },
  {
    id: 'pageCount',
    header: 'Pages',
    defaultEnabled: true,
    width: 9,
    getValue: (b) => b.pageCount,
  },
  {
    id: 'description',
    header: 'Blurb / Description',
    defaultEnabled: false,
    width: 44,
    wrapText: true,
    getValue: (b) => b.description,
  },
  {
    id: 'genres',
    header: 'Genres',
    defaultEnabled: true,
    width: 24,
    wrapText: true,
    getValue: (b) => joinList(b.genres),
  },
  {
    id: 'tags',
    header: 'Tags',
    defaultEnabled: true,
    width: 22,
    wrapText: true,
    getValue: (b) => joinList(b.tags),
  },
  {
    id: 'location',
    header: 'Location',
    defaultEnabled: true,
    width: 18,
    getValue: (b) => b.location,
  },
  {
    id: 'format',
    header: 'Format',
    defaultEnabled: true,
    width: 14,
    getValue: (b) => b.format,
  },
  {
    id: 'condition',
    header: 'Condition',
    defaultEnabled: true,
    width: 13,
    getValue: (b) => b.condition,
  },
  {
    id: 'readStatus',
    header: 'Read Status',
    defaultEnabled: true,
    width: 13,
    getValue: (b) => b.readStatus,
  },
  {
    id: 'personalRating',
    header: 'My Rating',
    defaultEnabled: true,
    width: 11,
    getValue: (b) => b.personalRating,
  },
  {
    id: 'ratingExternal',
    header: 'Avg Rating',
    defaultEnabled: true,
    width: 11,
    getValue: (b) => b.ratingExternal,
  },
  {
    id: 'ratingCount',
    header: 'Rating Count',
    defaultEnabled: true,
    width: 13,
    getValue: (b) => b.ratingCount,
  },
  {
    id: 'ratingSource',
    header: 'Rating Source',
    defaultEnabled: false,
    width: 15,
    getValue: (b) => b.ratingSource,
  },
  {
    id: 'externalUrl',
    header: 'External URL',
    defaultEnabled: false,
    width: 34,
    getValue: (b) => b.externalUrl,
  },
  {
    id: 'identifiers',
    header: 'Identifiers',
    defaultEnabled: false,
    width: 26,
    getValue: (b) => formatIdentifiers(b.identifiers),
  },
  {
    id: 'lentTo',
    header: 'Lent To',
    defaultEnabled: false,
    width: 16,
    getValue: (b) => b.lentTo,
  },
  {
    id: 'copyCount',
    header: 'Copies',
    defaultEnabled: false,
    width: 9,
    getValue: (b) => b.copyCount,
  },
  {
    id: 'notes',
    header: 'Notes',
    defaultEnabled: true,
    width: 34,
    wrapText: true,
    getValue: (b) => b.notes,
  },
  {
    id: 'enrichmentStatus',
    header: 'Enrichment Status',
    defaultEnabled: false,
    width: 17,
    getValue: (b) => b.enrichmentStatus,
  },
  {
    id: 'ocrRawText',
    header: 'OCR Raw Text',
    defaultEnabled: false,
    width: 40,
    wrapText: true,
    getValue: (b) => b.ocrRawText,
  },
  {
    id: 'createdAt',
    header: 'Added At',
    defaultEnabled: false,
    width: 22,
    getValue: (b) => b.createdAt,
  },
  {
    id: 'updatedAt',
    header: 'Updated At',
    defaultEnabled: false,
    width: 22,
    getValue: (b) => b.updatedAt,
  },
  {
    id: 'id',
    header: 'Record ID',
    defaultEnabled: false,
    width: 24,
    getValue: (b) => b.id,
  },
];

const MUSIC_INVENTORY_COLUMN_IDS = new Set([
  'genres', 'tags', 'location', 'condition', 'personalRating', 'lentTo', 'copyCount', 'notes',
]);
const MUSIC_OPTIONAL_COLUMN_IDS = new Set([
  'barcodeFormat', 'externalUrl', 'identifiers', 'createdAt', 'updatedAt', 'id',
]);

const MUSIC_EXPORT_COLUMNS: ExportColumnDef[] = [
  TITLE_COLUMN,
  {
    id: 'artistCredit',
    header: 'Artist Credit',
    defaultEnabled: true,
    width: 26,
    wrapText: true,
    getValue: (b) => b.artistCredit,
  },
  {
    id: 'musicFormat',
    header: 'Format',
    defaultEnabled: true,
    width: 14,
    getValue: (b) => b.musicFormat,
  },
  { ...BARCODE_COLUMN, defaultEnabled: true },
  { ...DATE_COLUMN, header: 'Release Date' },
  ...EXPORT_COLUMNS.filter((c) => MUSIC_INVENTORY_COLUMN_IDS.has(c.id)).map(
    (c) => ({ ...c, defaultEnabled: true }),
  ),
  ...EXPORT_COLUMNS.filter((c) => MUSIC_OPTIONAL_COLUMN_IDS.has(c.id)),
];

export const DEFAULT_ENABLED_COLUMN_IDS: string[] = EXPORT_COLUMNS.filter(
  (c) => c.defaultEnabled,
).map((c) => c.id);

export function getExportColumns(mediaType: CatalogKind): ExportColumnDef[] {
  return mediaType === 'music' ? MUSIC_EXPORT_COLUMNS : EXPORT_COLUMNS;
}

export function resolveExportColumns(
  selectedColumnIds?: string[],
  mediaType: CatalogKind = 'books',
): ExportColumnDef[] {
  const columns = getExportColumns(mediaType);
  if (selectedColumnIds?.length) {
    const wanted = new Set(selectedColumnIds);
    const resolved = columns.filter((c) => wanted.has(c.id));
    if (resolved.length > 0) return resolved;
  }
  return columns.filter((c) => c.defaultEnabled);
}

export function filterExportRecords(records: BookRecord[], mediaType: CatalogKind): BookRecord[] {
  return records.filter((record) => getCatalogKind(record) === mediaType);
}

/**
 * Produces a cross-platform safe folder name for ZIP bundle images:
 * `<isbn13 || isbn10 || id>` for Books, record ID for Music.
 */
export function getBookImageFolderName(book: BookRecord): string {
  const raw = getCatalogKind(book) === 'music'
    ? book.id
    : book.isbn13?.trim() || book.isbn10?.trim() || book.id;
  const sanitized = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\.+$/g, '')
    .trim();
  return sanitized || book.id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'book';
}

/**
 * Builds a deterministic `bookId -> uniqueFolderName` map so duplicate ISBNs
 * or copies get identical deduplicated folder names in both XLSX paths and ZIP entries.
 */
export function buildBookImageFolderMap(books: BookRecord[]): Map<string, string> {
  const usedFolders = new Set<string>();
  const folderMap = new Map<string, string>();

  for (const book of books) {
    const base = getBookImageFolderName(book);
    let folder = base;
    if (usedFolders.has(folder)) {
      const suffix = book.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 8) || 'copy';
      folder = `${base}_${suffix}`;
      let n = 2;
      while (usedFolders.has(folder)) {
        folder = `${base}_${suffix}_${n++}`;
      }
    }
    usedFolders.add(folder);
    folderMap.set(book.id, folder);
  }

  return folderMap;
}
