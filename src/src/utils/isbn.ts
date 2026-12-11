import { BarcodeFormat } from '../types/book';

export function normalizeIsbn(raw: string): string {
  return raw.replace(/[\s\-\u2010-\u2015]/g, '').toUpperCase();
}

export function isValidIsbn10(raw: string): boolean {
  const isbn = normalizeIsbn(raw);
  if (!/^\d{9}[\dX]$/.test(isbn)) {
    return false;
  }

  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const ch = isbn[i]!;
    const digit = ch === 'X' ? 10 : Number(ch);
    sum += (10 - i) * digit;
  }
  return sum % 11 === 0;
}

export function isValidIsbn13(raw: string): boolean {
  const isbn = normalizeIsbn(raw);
  if (!/^\d{13}$/.test(isbn)) {
    return false;
  }

  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number(isbn[i]!);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return check === Number(isbn[12]!);
}

export function isbn13To10(rawIsbn13: string): string | null {
  const isbn13 = normalizeIsbn(rawIsbn13);
  if (!isValidIsbn13(isbn13) || !isbn13.startsWith('978')) {
    return null;
  }

  const core = isbn13.slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    sum += (10 - i) * Number(core[i]!);
  }
  const rem = (11 - (sum % 11)) % 11;
  const check = rem === 10 ? 'X' : String(rem);
  return core + check;
}

export function isbn10To13(rawIsbn10: string): string | null {
  const isbn10 = normalizeIsbn(rawIsbn10);
  if (!isValidIsbn10(isbn10)) {
    return null;
  }

  const core = '978' + isbn10.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const digit = Number(core[i]!);
    sum += i % 2 === 0 ? digit : digit * 3;
  }
  const check = (10 - (sum % 10)) % 10;
  return core + String(check);
}

export function extractIsbnsFromText(text: string): {
  isbn13?: string;
  isbn10?: string;
} {
  let isbn13: string | undefined;
  let isbn10: string | undefined;
  let textWithoutIsbn13 = text;

  const isbn13Regex =
    /(?:^|[^0-9])(97[89](?:[\s\-\u2010-\u2015]*\d){10})(?![0-9])/g;
  for (const match of text.matchAll(isbn13Regex)) {
    const rawMatch = match[1] ?? '';
    const candidate = normalizeIsbn(rawMatch);
    if (isValidIsbn13(candidate)) {
      isbn13 = candidate;
      const start = (match.index ?? 0) + match[0].indexOf(rawMatch);
      textWithoutIsbn13 =
        text.slice(0, start) + ' '.repeat(rawMatch.length) + text.slice(start + rawMatch.length);
      break;
    }
  }

  const isbn10Regex =
    /(?:^|[^0-9])(\d(?:[\s\-\u2010-\u2015]*\d){8}[\s\-\u2010-\u2015]*[0-9Xx])(?![0-9Xx])/g;
  for (const match of textWithoutIsbn13.matchAll(isbn10Regex)) {
    const candidate = normalizeIsbn(match[1] ?? '');
    if (isValidIsbn10(candidate)) {
      isbn10 = candidate;
      break;
    }
  }

  if (isbn13 && !isbn10) {
    isbn10 = isbn13To10(isbn13) ?? undefined;
  } else if (isbn10 && !isbn13) {
    isbn13 = isbn10To13(isbn10) ?? undefined;
  }

  return { isbn13, isbn10 };
}

export interface ParsedBarcode {
  barcodeText: string;
  barcodeFormat: BarcodeFormat;
  isbn13?: string;
  isbn10?: string;
}

export function parseBookBarcode(
  text: string,
  format: BarcodeFormat,
): ParsedBarcode {
  const trimmed = text.trim();
  const result: ParsedBarcode = {
    barcodeText: trimmed,
    barcodeFormat: format,
  };

  if (format === BarcodeFormat.EAN_13) {
    // Handle EAN-13 with optional EAN-2 / EAN-5 price add-on
    const digitsOnly = normalizeIsbn(trimmed);
    const candidate13 =
      digitsOnly.length >= 13 ? digitsOnly.slice(0, 13) : digitsOnly;

    if (
      (candidate13.startsWith('978') || candidate13.startsWith('979')) &&
      isValidIsbn13(candidate13)
    ) {
      result.isbn13 = candidate13;
      result.isbn10 = isbn13To10(candidate13) ?? undefined;
    }
  }

  return result;
}
