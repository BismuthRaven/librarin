import { describe, expect, it } from 'vitest';
import type { BookRecord } from '../../types/book';
import {
  barcodeConflictsWithBook,
  collectBookIsbns,
  collectScannedIsbns,
  MEDIA_SLOT_CONFIG,
  MEDIA_SLOTS,
} from '../mediaRetake';

function bookWith(isbn13?: string, isbn10?: string): Pick<BookRecord, 'isbn13' | 'isbn10'> {
  return { isbn13, isbn10 };
}

describe('media retake slot config', () => {
  it('exposes the four catalog image slots with unique image keys', () => {
    const imageKeys = MEDIA_SLOTS.map((slot) => MEDIA_SLOT_CONFIG[slot].imageKey);
    expect(new Set(imageKeys).size).toBe(MEDIA_SLOTS.length);
    expect(MEDIA_SLOT_CONFIG.barcode.guideMode).toBe('barcode');
    expect(MEDIA_SLOT_CONFIG.cover.guideMode).toBe('book');
  });
});

describe('ISBN conflict detection for barcode retakes', () => {
  it('does not conflict when the scanned ISBN matches the book', () => {
    expect(
      barcodeConflictsWithBook(bookWith('9780306406157'), {
        isbn13: '9780306406157',
        isbn10: '0306406152',
      }),
    ).toBe(false);
  });

  it('treats 13 and 10 digit forms of the same ISBN as equal', () => {
    expect(
      barcodeConflictsWithBook(bookWith(undefined, '0306406152'), {
        isbn13: '978-0-306-40615-7',
      }),
    ).toBe(false);

    expect(
      barcodeConflictsWithBook(bookWith('978-0-306-40615-7'), {
        isbn10: '0306406152',
      }),
    ).toBe(false);
  });

  it('conflicts when the scanned ISBN belongs to a different book', () => {
    expect(
      barcodeConflictsWithBook(bookWith('9780306406157'), {
        isbn13: '9780141036144',
        isbn10: '0141036141',
      }),
    ).toBe(true);
  });

  it('conflicts when the book and the barcode share no ISBN form (979 prefix)', () => {
    expect(
      barcodeConflictsWithBook(bookWith('9780306406157'), {
        isbn13: '9791032305584',
      }),
    ).toBe(true);
  });

  it('does not conflict when the book has no ISBN yet', () => {
    expect(
      barcodeConflictsWithBook(bookWith(), { isbn13: '9780141036144' }),
    ).toBe(false);
  });

  it('does not conflict when the barcode resolves no ISBN at all', () => {
    expect(barcodeConflictsWithBook(bookWith('9780306406157'), {})).toBe(false);
  });

  it('collects normalized variants from both stored ISBN fields', () => {
    const variants = collectBookIsbns(bookWith('978-0-306-40615-7', '0-8044-2957-X'));
    expect(variants.has('9780306406157')).toBe(true);
    expect(variants.has('0306406152')).toBe(true);
    expect(variants.has('080442957X')).toBe(true);
    expect(variants.has('9780804429573')).toBe(true);

    const scanned = collectScannedIsbns({ isbn13: '9780143127741' });
    expect(scanned.has('0143127748')).toBe(true);
  });
});
