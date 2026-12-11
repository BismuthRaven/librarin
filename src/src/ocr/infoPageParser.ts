import type { BookRecord } from '../types/book';
import { extractIsbnsFromText } from '../utils/isbn';

const BOILERPLATE_PATTERNS: RegExp[] = [
  /^all rights reserved/i,
  /^no part of this (?:book|publication|work)/i,
  /^without (?:the )?(?:prior )?written permission/i,
  /^printed in\b/i,
  /^manufactured in\b/i,
  /^typeset in\b/i,
  /^book design by\b/i,
  /^cover design by\b/i,
  /^jacket design by\b/i,
  /^library of congress/i,
  /^cataloging[- ]in[- ]publication/i,
  /^british library cataloguing/i,
  /^isbn\b/i,
  /^e-?isbn\b/i,
  /^lccn\b/i,
  /^issn\b/i,
  /^10\s*9\s*8\s*7/,
  /^1\s*2\s*3\s*4\s*5/,
  /^www\./i,
  /^https?:\/\//i,
  /^for information address/i,
  /^visit our web\s?site/i,
  /^a division of\b/i,
  /^an imprint of\b/i,
];

const PUBLISHER_KEYWORD_RE =
  /\b(?:University Press|Press|Books|Publishers?|Publishing(?:\s+Group|\s+House|\s+Company)?|Editions|Imprint|House|Publications|Penguin|Random House|HarperCollins|Simon\s*&\s*Schuster|Macmillan|Hachette|Scholastic|Knopf|Doubleday|Vintage|Bantam|Tor|Orbit|Norton|Routledge|O'Reilly|Addison[- ]Wesley|Wiley|Springer|MIT Press|Oxford|Cambridge)\b/i;

const ADDRESS_TAIL_RE =
  /[.,;]?\s+\b(?:New York|London|Boston|Chicago|San Francisco|Toronto|Sydney|Oxford|Cambridge|awan|NY|CA|MA|IL|UK|U\.S\.A\.|USA)\b.*$/i;

function normalizeOcrWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00A0\t]+/g, ' ')
    .replace(/[ ]{2,}/g, ' ');
}

/**
 * Normalizes common OCR digit confusions inside ISBN lines (e.g. O -> 0, l/I -> 1, S -> 5)
 * when `extractIsbnsFromText` did not immediately find a valid check-digit match.
 */
function extractIsbnsWithOcrTolerance(rawText: string): {
  isbn13?: string;
  isbn10?: string;
} {
  const direct = extractIsbnsFromText(rawText);
  if (direct.isbn13 && direct.isbn10) {
    return direct;
  }

  const lines = rawText.split(/\r?\n/);
  const repairedLines: string[] = [];

  for (const line of lines) {
    if (!/\b(?:isbn|97[89])\b/i.test(line)) continue;
    const afterLabel = line.replace(/^.*?\bisbn(?:-?1[03])?\s*:?\s*/i, '');
    const repaired = afterLabel.replace(/[OoQD]/g, '0').replace(/[Il|]/g, '1');
    repairedLines.push(repaired);
  }

  if (repairedLines.length === 0) {
    return direct;
  }

  const fallback = extractIsbnsFromText(repairedLines.join('\n'));
  return {
    isbn13: direct.isbn13 ?? fallback.isbn13,
    isbn10: direct.isbn10 ?? fallback.isbn10,
  };
}

function isPlausibleYear(year: number): boolean {
  const maxYear = new Date().getFullYear() + 1;
  return year >= 1450 && year <= maxYear;
}

function extractPublishedYear(lines: string[]): string | undefined {
  const priorityPatterns: RegExp[] = [
    /\b(?:text\s+)?copyright\s*(?:©|\(c\)|\bc\b)?\s*(?:1[4-9]\d{2}|20\d{2})\b/i,
    /(?:©|\(c\))\s*(?:1[4-9]\d{2}|20\d{2})\b/i,
    /\bfirst\s+(?:published|printing|edition|issued)\b[^0-9]*(?:1[4-9]\d{2}|20\d{2})\b/i,
    /\bpublished\b[^0-9]{0,30}\b(?:1[4-9]\d{2}|20\d{2})\b/i,
  ];

  for (const pattern of priorityPatterns) {
    for (const line of lines) {
      if (!pattern.test(line)) continue;
      const yearMatches = line.match(/\b(1[4-9]\d{2}|20\d{2})\b/g);
      if (!yearMatches) continue;
      for (const ym of yearMatches) {
        const year = Number(ym);
        if (isPlausibleYear(year)) {
          return String(year);
        }
      }
    }
  }

  // Secondary check: copyright symbol followed by words then year on same line
  for (const line of lines) {
    if (/(?:copyright|©|\(c\))/i.test(line)) {
      const yearMatches = line.match(/\b(1[4-9]\d{2}|20\d{2})\b/g);
      if (yearMatches) {
        for (const ym of yearMatches) {
          const year = Number(ym);
          if (isPlausibleYear(year)) {
            return String(year);
          }
        }
      }
    }
  }

  return undefined;
}

function cleanPublisherCandidate(raw: string): string | undefined {
  let cleaned = raw
    .replace(/^[\s:,\-–—•|]+/, '')
    .replace(/[\s:,\-–—•|]+$/, '')
    .trim();

  // Strip trailing year or "in YYYY" clauses
  cleaned = cleaned
    .replace(/\s+\bin\s+(?:the\s+United\s+States.*|(?:1[4-9]\d{2}|20\d{2})\b.*)$/i, '')
    .replace(/\s*,?\s*(?:1[4-9]\d{2}|20\d{2})\.?$/, '')
    .replace(ADDRESS_TAIL_RE, '')
    .replace(/\s*,\s*(?:an?\s+imprint|a\s+division)\b.*$/i, '')
    .replace(/[.;:,]+$/, '')
    .trim();

  if (cleaned.length < 3 || cleaned.length > 85) {
    return undefined;
  }
  if (/^(?:the\s+author|arrangement\s+with)\b/i.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

function extractPublisher(lines: string[]): string | undefined {
  // 1. Explicit "Published by ..." / "First published ... by ..."
  const explicitPatterns: RegExp[] = [
    /\b(?:first\s+)?published(?:\s+in\s+[A-Za-z .]+)?(?:\s+in\s+\d{4})?\s+by\s+(.+)$/i,
    /\ba\s+publication\s+of\s+(.+)$/i,
  ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const pat of explicitPatterns) {
      const match = line.match(pat);
      if (match) {
        let rawCandidate = match[1]?.trim() ?? '';
        if (!rawCandidate && i + 1 < lines.length) {
          rawCandidate = lines[i + 1]!;
        }
        const cleaned = cleanPublisherCandidate(rawCandidate);
        if (cleaned) return cleaned;
      }
    }
    if (/^(?:first\s+)?published\s+by$/i.test(line) && i + 1 < lines.length) {
      const cleaned = cleanPublisherCandidate(lines[i + 1]!);
      if (cleaned) return cleaned;
    }
  }

  // 2. Standalone publisher / imprint line containing Press, Books, Publishing, etc.
  for (const line of lines) {
    if (line.length < 4 || line.length > 80) continue;
    if (BOILERPLATE_PATTERNS.some((re) => re.test(line))) continue;
    if (/(?:copyright|©|\(c\)|isbn|printed|rights\s+reserved)/i.test(line)) {
      continue;
    }

    if (PUBLISHER_KEYWORD_RE.test(line)) {
      const cleaned = cleanPublisherCandidate(line);
      if (cleaned) return cleaned;
    }
  }

  return undefined;
}

function cleanPersonName(raw: string): string | undefined {
  const cleaned = raw
    .replace(/^(?:text\s+)?copyright\s*(?:©|\(c\))?\s*(?:\d{4}(?:\s*[-–,]\s*\d{4})*)?\s*(?:by\s+)?/i, '')
    .replace(/^(?:©|\(c\))\s*(?:\d{4}(?:\s*[-–,]\s*\d{4})*)?\s*(?:by\s+)?/i, '')
    .replace(/^by\s+/i, '')
    .replace(/[.;:,]+$/, '')
    .trim();

  if (cleaned.length < 3 || cleaned.length > 70) return undefined;

  // Reject corporate / publisher / estate / non-person copyright holders
  if (
    /\b(?:Inc\.?|LLC|Ltd\.?|Corp\.?|Company|Co\.|Press|Books|Publishing|Publishers?|Group|University|Foundation|Institute|Society|Trustees|Division|Imprint|Edition|All\s+rights)\b/i.test(
      cleaned,
    )
  ) {
    return undefined;
  }

  if (/\d/.test(cleaned)) return undefined;

  const words = cleaned.split(/\s+/);
  if (words.length < 2 || words.length > 6) return undefined;

  // Check that words look like capitalized name tokens (allowing particles like de, van, von, le, la, of)
  const particles = new Set(['de', 'del', 'della', 'van', 'von', 'der', 'le', 'la', 'du', 'da', 'dos', 'al', 'jr', 'sr', 'ii', 'iii']);
  const validTokens = words.every((w) => {
    const bare = w.replace(/[.'’-]/g, '');
    if (!bare) return false;
    if (particles.has(bare.toLowerCase())) return true;
    return /^[A-Z\u00C0-\u00DC]/.test(bare);
  });

  if (!validTokens) return undefined;

  return cleaned;
}

function splitAuthorList(raw: string): string[] {
  const segments = raw
    .split(/\s*(?:,\s+and\s+|\s+and\s+|\s*&\s*|;\s*)\s*/i)
    .map((part) => cleanPersonName(part))
    .filter((name): name is string => Boolean(name));

  if (segments.length > 0) {
    return Array.from(new Set(segments));
  }

  const single = cleanPersonName(raw);
  return single ? [single] : [];
}

function toSmartTitleCase(line: string): string {
  const letters = line.replace(/[^A-Za-z]/g, '');
  if (letters.length > 3 && letters === letters.toUpperCase()) {
    const minor = new Set([
      'a',
      'an',
      'and',
      'as',
      'at',
      'but',
      'by',
      'for',
      'from',
      'in',
      'into',
      'nor',
      'of',
      'on',
      'or',
      'the',
      'to',
      'with',
    ]);
    return line
      .toLowerCase()
      .split(/\s+/)
      .map((word, idx) => {
        if (idx > 0 && minor.has(word)) return word;
        return word.charAt(0).toUpperCase() + word.slice(1);
      })
      .join(' ');
  }
  return line;
}

function extractAuthors(lines: string[]): string[] | undefined {
  // 1. Look for "Copyright © YYYY by Author Name"
  for (const line of lines) {
    const copyrightBy = line.match(
      /(?:copyright\s*(?:©|\(c\))?|©|\(c\))\s*(?:1[4-9]\d{2}|20\d{2})(?:\s*[-–,]\s*(?:1[4-9]\d{2}|20\d{2}))*\s+by\s+(.+)$/i,
    );
    if (copyrightBy?.[1]) {
      const authors = splitAuthorList(copyrightBy[1]);
      if (authors.length > 0) return authors;
    }
  }

  // 2. Look for "© YYYY Author Name" (without "by")
  for (const line of lines) {
    const symbolHolder = line.match(
      /(?:copyright\s*(?:©|\(c\))|©|\(c\))\s*(?:1[4-9]\d{2}|20\d{2})\s+([A-Z][A-Za-z.'’\- ]+)$/,
    );
    if (symbolHolder?.[1]) {
      const authors = splitAuthorList(symbolHolder[1]);
      if (authors.length > 0) return authors;
    }
  }

  // 3. Look for standalone "by <Author Name>" near the top of the page (excluding "Published by", "Design by", etc.)
  const topLines = lines.slice(0, 8);
  for (const line of topLines) {
    const byMatch = line.match(/^by\s+([A-Z][A-Za-z.'’\- ,&]+)$/i);
    if (byMatch?.[1]) {
      const authors = splitAuthorList(byMatch[1]);
      if (authors.length > 0) return authors;
    }
  }

  // 4. CIP author/title entry: "Lastname, Firstname, YYYY- / Title / by Firstname Lastname."
  const joined = lines.join(' ');
  const cipStatement = joined.match(
    /\/\s*(?:by\s+)?([A-Z][A-Za-z.'’\-]+(?:\s+[A-Z][A-Za-z.'’\-]+){1,3})\s*\./,
  );
  if (cipStatement?.[1]) {
    const authors = splitAuthorList(cipStatement[1]);
    if (authors.length > 0) return authors;
  }

  return undefined;
}

function extractTitle(
  lines: string[],
  publisher?: string,
  authors?: string[],
): string | undefined {
  // 1. Check CIP data block if present: "... / Title / by Author" or line preceding "p. cm."
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cipSlash = line.match(/^([^/]{3,80}?)\s*\/\s*(?:by\s+)?[A-Z]/);
    if (cipSlash?.[1]) {
      const candidate = cipSlash[1].replace(/\s*:\s*$/, '').trim();
      if (
        candidate.length >= 3 &&
        !BOILERPLATE_PATTERNS.some((re) => re.test(candidate)) &&
        !/,/g.test(candidate.split(' ')[0] ?? '')
      ) {
        return toSmartTitleCase(candidate);
      }
    }
  }

  // 2. Check top 4 lines for a clean title heading before copyright/published/boilerplate lines
  const maxTopIndex = Math.min(lines.length, 4);
  for (let i = 0; i < maxTopIndex; i++) {
    const line = lines[i]!;

    // Stop scanning top heading if we already hit copyright or publication boilerplate
    if (
      /(?:copyright|©|\(c\)|first\s+published|published\s+by|all\s+rights\s+reserved|isbn|library\s+of\s+congress|printed\s+in)/i.test(
        line,
      )
    ) {
      break;
    }

    if (BOILERPLATE_PATTERNS.some((re) => re.test(line))) continue;
    if (/^by\s+/i.test(line)) continue;
    if (line.length < 2 || line.length > 90) continue;
    if (/^\d+$/.test(line)) continue;

    // Avoid mistaking publisher or author name for the title
    if (publisher && line.toLowerCase().includes(publisher.toLowerCase())) {
      continue;
    }
    if (PUBLISHER_KEYWORD_RE.test(line)) continue;
    if (
      authors?.some(
        (a) => line.toLowerCase() === a.toLowerCase() || line.toLowerCase() === `by ${a.toLowerCase()}`,
      )
    ) {
      continue;
    }

    // Must contain at least one word of 2+ letters and not look like a full sentence of legal prose
    if (!/[A-Za-z]{2,}/.test(line)) continue;
    if (line.split(/\s+/).length > 12) continue;

    return toSmartTitleCase(line.replace(/[.:;]+$/, '').trim());
  }

  return undefined;
}

/**
 * Parses raw OCR text from a book's Copyright / Info page to extract
 * validated ISBN-13 / ISBN-10, publication year, publisher, and best-effort title/authors.
 */
export function parseCopyrightPage(rawText: string): Partial<BookRecord> {
  const result: Partial<BookRecord> = {};
  if (!rawText || !rawText.trim()) {
    return result;
  }

  const normalized = normalizeOcrWhitespace(rawText);
  const lines = normalized
    .split('\n')
    .map((line) => line.replace(/^[\s•*|~_]+|[\s•*|~_]+$/g, '').trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return result;
  }

  const { isbn13, isbn10 } = extractIsbnsWithOcrTolerance(normalized);
  if (isbn13) result.isbn13 = isbn13;
  if (isbn10) result.isbn10 = isbn10;

  const publishedDate = extractPublishedYear(lines);
  if (publishedDate) result.publishedDate = publishedDate;

  const publisher = extractPublisher(lines);
  if (publisher) result.publisher = publisher;

  const authors = extractAuthors(lines);
  if (authors && authors.length > 0) result.authors = authors;

  const title = extractTitle(lines, publisher, authors);
  if (title) result.title = title;

  return result;
}

function isBarcodeOrPriceNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;

  // ISBN / EAN / price lines commonly captured at the bottom of a back cover
  if (/^(?:isbn(?:-?1[03])?\b|ean\b)/i.test(trimmed)) return true;
  if (/^97[89][\d\s-]{9,}$/.test(trimmed)) return true;
  if (
    /^(?:US|USA|CAN|CANADA|UK|GBP|EUR|AUD)?\s*[$£€]\s*\d+(?:\.\d{2})?(?:\s*\/\s*(?:CAN|UK|[$£€])\s*\d+(?:\.\d{2})?)*$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^(?:cover\s+(?:design|illustration|art|photograph)|jacket\s+design|printed\s+in)\b/i.test(trimmed)) {
    return true;
  }
  if (/^(?:www\.|https?:\/\/)\S+$/i.test(trimmed)) return true;

  // Pure OCR garbage line (mostly punctuation/pipes/digits with almost no letters)
  const alphaCount = (trimmed.match(/[A-Za-z]/g) ?? []).length;
  if (alphaCount === 0) return true;
  if (trimmed.length <= 3 && alphaCount < 2 && !/^(?:a|i)$/i.test(trimmed)) {
    return true;
  }
  if (alphaCount / trimmed.length < 0.35) return true;

  return false;
}

/**
 * Cleans OCR output from a book back-cover blurb:
 * - Strips OCR border/barcode/price noise lines
 * - Rejoins hyphenated line-break word splits (`extraor-\ndinary` -> `extraordinary`)
 * - Unwraps hard line breaks within paragraphs while preserving double-newline paragraph breaks
 */
export function cleanBlurbText(rawText: string): string {
  if (!rawText || !rawText.trim()) {
    return '';
  }

  const rawLines = rawText
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00A0\t]+/g, ' ')
    .split('\n');

  const paragraphs: string[][] = [[]];

  for (const rawLine of rawLines) {
    // Strip leading/trailing OCR edge artifacts like stray pipes or brackets
    const cleanedLine = rawLine
      .replace(/^[\s|\\/_~•·]+/, '')
      .replace(/[\s|\\/_~]+$/, '')
      .replace(/[ ]{2,}/g, ' ')
      .trim();

    if (!cleanedLine) {
      if (paragraphs[paragraphs.length - 1]!.length > 0) {
        paragraphs.push([]);
      }
      continue;
    }

    if (isBarcodeOrPriceNoiseLine(cleanedLine)) {
      continue;
    }

    paragraphs[paragraphs.length - 1]!.push(cleanedLine);
  }

  const joinedParagraphs = paragraphs
    .filter((lines) => lines.length > 0)
    .map((lines) => {
      let acc = lines[0]!;
      for (let i = 1; i < lines.length; i++) {
        const next = lines[i]!;
        // De-hyphenate end-of-line word wraps when next line starts with a lowercase letter
        const hyphenMatch = acc.match(/([A-Za-z]{2,})[-‐‑‒–]\s*$/);
        if (hyphenMatch && /^[a-z]/.test(next)) {
          acc = acc.replace(/[-‐‑‒–]\s*$/, '') + next;
        } else {
          acc = `${acc} ${next}`;
        }
      }
      return acc.replace(/[ ]{2,}/g, ' ').trim();
    })
    .filter((p) => p.length > 0);

  return joinedParagraphs.join('\n\n');
}
