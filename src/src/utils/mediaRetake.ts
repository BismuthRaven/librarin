import type { BookMedia, BookRecord } from '../types/book';
import { isbn10To13, isbn13To10, normalizeIsbn } from './isbn';

/** A single capturable image slot on a catalog record. */
export type MediaSlot = 'cover' | 'barcode' | 'blurb' | 'infoPage';

export type MediaFilterMode = 'scanny' | 'color-cover' | 'ocr-soft';

export interface MediaSlotConfig {
  label: string;
  /** BookMedia key that stores the full-resolution image. */
  imageKey: keyof Omit<BookMedia, 'bookId'>;
  /** BookMedia key that stores the thumbnail, when the slot keeps one. */
  thumbKey: keyof Omit<BookMedia, 'bookId'> | null;
  guideMode: 'book' | 'barcode';
  filter: MediaFilterMode;
  fullMime: 'image/jpeg' | 'image/png';
  thumbMime: 'image/jpeg' | 'image/png';
  hint: string;
}

export const MEDIA_SLOTS: MediaSlot[] = ['cover', 'barcode', 'blurb', 'infoPage'];

export const MEDIA_FULL_MAX_DIM = 1920;
export const MEDIA_THUMB_MAX_DIM = 240;

/**
 * Per-slot capture settings. Mirrors the processing the guided scan workflow
 * uses so a retaken image is indistinguishable from an originally scanned one.
 */
export const MEDIA_SLOT_CONFIG: Record<MediaSlot, MediaSlotConfig> = {
  cover: {
    label: 'Cover',
    imageKey: 'coverImage',
    thumbKey: 'coverThumb',
    guideMode: 'book',
    filter: 'color-cover',
    fullMime: 'image/jpeg',
    thumbMime: 'image/jpeg',
    hint: 'Centre the front cover inside the frame.',
  },
  barcode: {
    label: 'Barcode',
    imageKey: 'barcodeImage',
    thumbKey: 'barcodeThumb',
    guideMode: 'barcode',
    filter: 'scanny',
    fullMime: 'image/png',
    thumbMime: 'image/png',
    hint: 'Align the ISBN barcode inside the strip.',
  },
  blurb: {
    label: 'Blurb',
    imageKey: 'blurbImage',
    thumbKey: null,
    guideMode: 'book',
    filter: 'ocr-soft',
    fullMime: 'image/png',
    thumbMime: 'image/jpeg',
    hint: 'Capture the full back-cover blurb.',
  },
  infoPage: {
    label: 'Info / Copyright Page',
    imageKey: 'infoPageImage',
    thumbKey: null,
    guideMode: 'book',
    filter: 'ocr-soft',
    fullMime: 'image/png',
    thumbMime: 'image/jpeg',
    hint: 'Capture the copyright page text.',
  },
};

export interface ScannedIsbnPair {
  isbn13?: string;
  isbn10?: string;
}

function addIsbnVariants(target: Set<string>, value: string | undefined): void {
  if (!value) return;
  const normalized = normalizeIsbn(value);
  if (!normalized) return;
  target.add(normalized);

  if (/^\d{13}$/.test(normalized)) {
    const asTen = isbn13To10(normalized);
    if (asTen) target.add(asTen);
  } else if (/^\d{9}[\dX]$/.test(normalized)) {
    const asThirteen = isbn10To13(normalized);
    if (asThirteen) target.add(asThirteen);
  }
}

/** Every ISBN form (13, 10, and the 13↔10 equivalent) already stored on a book. */
export function collectBookIsbns(
  book: Pick<BookRecord, 'isbn13' | 'isbn10'>,
): Set<string> {
  const values = new Set<string>();
  addIsbnVariants(values, book.isbn13);
  addIsbnVariants(values, book.isbn10);
  return values;
}

/** Every ISBN form resolved from a scanned barcode. */
export function collectScannedIsbns(scanned: ScannedIsbnPair): Set<string> {
  const values = new Set<string>();
  addIsbnVariants(values, scanned.isbn13);
  addIsbnVariants(values, scanned.isbn10);
  return values;
}

/**
 * True when a scanned barcode resolves to an ISBN that does not belong to the
 * book it was scanned against. A book with no ISBN yet, or a barcode with no
 * ISBN (e.g. a retail UPC), never counts as a conflict — only a genuinely
 * different ISBN does.
 */
export function barcodeConflictsWithBook(
  book: Pick<BookRecord, 'isbn13' | 'isbn10'>,
  scanned: ScannedIsbnPair,
): boolean {
  const known = collectBookIsbns(book);
  const next = collectScannedIsbns(scanned);
  if (known.size === 0 || next.size === 0) return false;

  for (const value of next) {
    if (known.has(value)) return false;
  }
  return true;
}
