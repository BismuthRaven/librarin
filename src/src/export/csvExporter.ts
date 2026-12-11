import type { BookRecord } from '../types/book';
import { filterExportRecords } from './exportColumns';

const CALIBRE_HEADERS = [
  'title',
  'authors',
  'isbn',
  'publisher',
  'pubdate',
  'series',
  'series_index',
  'tags',
  'comments',
  'rating',
  'identifiers',
  'location',
  'format',
  'condition',
] as const;

/**
 * RFC 4180 CSV field escaping: quotes fields containing commas, double quotes,
 * CR, or LF, doubling any internal double quotes.
 */
export function escapeCsvField(value: string | number | undefined | null): string {
  if (value === undefined || value === null) return '';
  const str = String(value);
  if (
    str.includes('"') ||
    str.includes(',') ||
    str.includes('\n') ||
    str.includes('\r')
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildIdentifiersField(book: BookRecord): string {
  const parts: string[] = [];
  const seen = new Set<string>();

  if (book.isbn13) {
    parts.push(`isbn:${book.isbn13}`);
    seen.add('isbn');
  } else if (book.isbn10) {
    parts.push(`isbn:${book.isbn10}`);
    seen.add('isbn');
  }

  for (const [k, v] of Object.entries(book.identifiers ?? {})) {
    if (!v || seen.has(k)) continue;
    parts.push(`${k}:${v}`);
  }

  return parts.join(',');
}

function buildCommentsField(book: BookRecord): string {
  const sections: string[] = [];
  if (book.description?.trim()) sections.push(book.description.trim());
  if (book.notes?.trim()) sections.push(`Notes: ${book.notes.trim()}`);
  return sections.join('\n\n');
}

export function generateCalibreCsv(records: BookRecord[]): string {
  const lines: string[] = [CALIBRE_HEADERS.join(',')];

  for (const book of filterExportRecords(records, 'books')) {
    const tagsMerged = Array.from(
      new Set([...(book.genres ?? []), ...(book.tags ?? [])].filter(Boolean)),
    );

    const row: (string | number | undefined)[] = [
      book.subtitle ? `${book.title}: ${book.subtitle}` : book.title,
      book.authors.join(' & '),
      book.isbn13 ?? book.isbn10 ?? '',
      book.publisher ?? '',
      book.publishedDate ?? '',
      book.series ?? '',
      book.seriesIndex,
      tagsMerged.join(', '),
      buildCommentsField(book),
      book.personalRating ?? book.ratingExternal,
      buildIdentifiersField(book),
      book.location ?? '',
      book.format ?? '',
      book.condition ?? '',
    ];

    lines.push(row.map(escapeCsvField).join(','));
  }

  // UTF-8 BOM for Excel compatibility + CRLF line endings per RFC 4180
  return `\uFEFF${lines.join('\r\n')}`;
}
