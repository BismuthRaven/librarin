import { describe, expect, it } from 'vitest';
import { BarcodeFormat } from '../../types/book';
import {
  extractIsbnsFromText,
  isbn10To13,
  isbn13To10,
  isValidIsbn10,
  isValidIsbn13,
  normalizeIsbn,
  parseBookBarcode,
} from '../isbn';

describe('isbn utilities', () => {
  it('normalizes hyphens, spaces, and lowercase x', () => {
    expect(normalizeIsbn('978-0-14-103614-4')).toBe('9780141036144');
    expect(normalizeIsbn(' 0-8044-2957-x ')).toBe('080442957X');
  });

  it('validates ISBN-10 including X check digit', () => {
    expect(isValidIsbn10('0-306-40615-2')).toBe(true);
    expect(isValidIsbn10('0-8044-2957-X')).toBe(true);
    expect(isValidIsbn10('0-8044-2957-x')).toBe(true);
    expect(isValidIsbn10('0-306-40615-3')).toBe(false);
    expect(isValidIsbn10('12345')).toBe(false);
  });

  it('validates ISBN-13 for 978 and 979 prefixes', () => {
    expect(isValidIsbn13('978-0-306-40615-7')).toBe(true);
    expect(isValidIsbn13('979-10-323-0558-4')).toBe(true);
    expect(isValidIsbn13('978-0-306-40615-8')).toBe(false);
    expect(isValidIsbn13('978030640615')).toBe(false);
  });

  it('converts between ISBN-13 and ISBN-10', () => {
    expect(isbn13To10('978-0-306-40615-7')).toBe('0306406152');
    expect(isbn13To10('978-0-8044-2957-3')).toBe('080442957X');
    // 979 prefix has no ISBN-10 equivalent
    expect(isbn13To10('979-10-323-0558-4')).toBeNull();

    expect(isbn10To13('0-306-40615-2')).toBe('9780306406157');
    expect(isbn10To13('0-8044-2957-X')).toBe('9780804429573');
    expect(isbn10To13('invalid')).toBeNull();
  });

  it('extracts ISBNs from noisy OCR text', () => {
    const noisy1 = `
      First Edition 2021
      Copyright © 2021 Acme Press
      ISBN 978-0-14-312774-1 (pbk.)
      Printed in USA 10 9 8 7 6 5 4 3 2 1
    `;
    expect(extractIsbnsFromText(noisy1)).toEqual({
      isbn13: '9780143127741',
      isbn10: '0143127748',
    });

    const noisy2 = `
      Cataloging-in-Publication Data
      ISBN-10: 0 8044 2957 x
      LCCN 99-12345
    `;
    expect(extractIsbnsFromText(noisy2)).toEqual({
      isbn13: '9780804429573',
      isbn10: '080442957X',
    });

    const noisy3 = `
      ISBN 979-10-323-0558-4
    `;
    expect(extractIsbnsFromText(noisy3)).toEqual({
      isbn13: '9791032305584',
      isbn10: undefined,
    });
  });

  it('parses book barcodes and ignores non-book EAN/UPC', () => {
    expect(parseBookBarcode('9780306406157', BarcodeFormat.EAN_13)).toEqual({
      barcodeText: '9780306406157',
      barcodeFormat: BarcodeFormat.EAN_13,
      isbn13: '9780306406157',
      isbn10: '0306406152',
    });

    // EAN-13 with EAN-5 price add-on
    expect(
      parseBookBarcode('978030640615752499', BarcodeFormat.EAN_13),
    ).toEqual({
      barcodeText: '978030640615752499',
      barcodeFormat: BarcodeFormat.EAN_13,
      isbn13: '9780306406157',
      isbn10: '0306406152',
    });

    // Non-book retail barcode
    expect(parseBookBarcode('012345678905', BarcodeFormat.UPC_A)).toEqual({
      barcodeText: '012345678905',
      barcodeFormat: BarcodeFormat.UPC_A,
    });
  });
});
