import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { BarcodeFormat, type BookMedia, type BookRecord } from '../../types/book';
import { escapeCsvField, generateCalibreCsv } from '../csvExporter';
import {
  DEFAULT_ENABLED_COLUMN_IDS,
  getBookImageFolderName,
  resolveExportColumns,
} from '../exportColumns';
import { generateXlsxBuffer } from '../xlsxExporter';
import { generateZipBundle } from '../zipExporter';

// Minimal valid 1x1 PNG bytes
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeSampleBooks(): BookRecord[] {
  return [
    {
      id: 'book-1',
      isbn13: '9780441172719',
      isbn10: '0441172717',
      barcodeText: '9780441172719',
      barcodeFormat: BarcodeFormat.EAN_13,
      title: 'Dune',
      subtitle: 'Special "40th" Edition, Part 1',
      authors: ['Frank Herbert'],
      series: 'Dune Chronicles',
      seriesIndex: 1,
      publisher: 'Ace Books',
      publishedDate: '1965-08-01',
      pageCount: 688,
      description: 'Set on the desert planet Arrakis.\nA classic sci-fi epic.',
      genres: ['Science Fiction', 'Classic'],
      tags: ['favorites', 'shelf-a'],
      ratingExternal: 4.27,
      ratingCount: 1500000,
      ratingSource: 'custom_api',
      identifiers: { source: '44767458', openlibrary: 'OL893415W' },
      externalUrl: 'https://openlibrary.org/works/OL893415W',
      location: 'Living Room',
      format: 'Paperback',
      condition: 'Very Good',
      readStatus: 'Read',
      personalRating: 5,
      notes: 'Signed copy, keep dry.',
      copyCount: 1,
      enrichmentStatus: 'enriched',
      userEditedFields: [],
      createdAt: '2026-01-01T10:00:00.000Z',
      updatedAt: '2026-01-02T10:00:00.000Z',
    },
    {
      id: 'book-2',
      title: 'The Left Hand of Darkness',
      authors: ['Ursula K. Le Guin'],
      genres: ['Science Fiction'],
      tags: ['hugo-winner'],
      identifiers: {},
      readStatus: 'Unread',
      copyCount: 1,
      enrichmentStatus: 'manual',
      userEditedFields: ['title'],
      createdAt: '2026-01-03T10:00:00.000Z',
      updatedAt: '2026-01-03T10:00:00.000Z',
    },
  ];
}

function makeSampleMedia(): Map<string, BookMedia> {
  const pngBlob = new Blob([TINY_PNG_BYTES], { type: 'image/png' });
  const jpgBlob = new Blob([TINY_PNG_BYTES], { type: 'image/jpeg' });
  const map = new Map<string, BookMedia>();
  map.set('book-1', {
    bookId: 'book-1',
    coverImage: jpgBlob,
    coverThumb: pngBlob,
    barcodeImage: pngBlob,
    barcodeThumb: pngBlob,
    blurbImage: jpgBlob,
    infoPageImage: jpgBlob,
  });
  return map;
}

function makeSampleMusic(): BookRecord {
  return {
    ...makeSampleBooks()[1]!,
    id: 'release-1',
    mediaType: 'music',
    title: 'Example Release',
    authors: [],
    artistCredit: 'Example Artist',
    musicFormat: 'Vinyl',
    barcodeText: '0012345678905',
    publishedDate: '2026-12',
    location: 'Record shelf',
    condition: 'Very Good',
    copyCount: 2,
    notes: 'Gatefold sleeve',
  };
}

describe('exportColumns', () => {
  it('resolves default columns when none are specified', () => {
    const cols = resolveExportColumns();
    expect(cols.map((c) => c.id)).toEqual(DEFAULT_ENABLED_COLUMN_IDS);
  });

  it('resolves Music defaults and rejects column IDs from the other scope', () => {
    const musicDefaults = resolveExportColumns(undefined, 'music').map((c) => c.id);
    expect(musicDefaults).toEqual([
      'title', 'artistCredit', 'musicFormat', 'barcodeText', 'publishedDate',
      'genres', 'tags', 'location', 'condition', 'personalRating', 'lentTo', 'copyCount', 'notes',
    ]);
    expect(resolveExportColumns(['authors', 'isbn13', 'format'], 'music').map((c) => c.id))
      .toEqual(musicDefaults);
    expect(resolveExportColumns(['title', 'authors', 'artistCredit'], 'music').map((c) => c.id))
      .toEqual(['title', 'artistCredit']);
    expect(resolveExportColumns(['title', 'authors', 'artistCredit']).map((c) => c.id))
      .toEqual(['title', 'authors']);
  });

  it('sanitizes ZIP image folder names across platforms', () => {
    const book = makeSampleBooks()[0]!;
    expect(getBookImageFolderName(book)).toBe('9780441172719');

    const unsafeBook: BookRecord = {
      ...makeSampleBooks()[1]!,
      isbn13: '978:0/12*34?56.',
    };
    expect(getBookImageFolderName(unsafeBook)).toBe('978_0_12_34_56');
  });
});

describe('csvExporter', () => {
  it('escapes RFC 4180 special characters properly', () => {
    expect(escapeCsvField('plain')).toBe('plain');
    expect(escapeCsvField('a, b')).toBe('"a, b"');
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvField('line1\nline2')).toBe('"line1\nline2"');
  });

  it('generates UTF-8 BOM Calibre CSV with expected headers and rows', () => {
    const books = makeSampleBooks();
    const csv = generateCalibreCsv(books);

    expect(csv.startsWith('\uFEFF')).toBe(true);
    const body = csv.slice(1);
    const lines = body.split('\r\n');
    expect(lines[0]).toBe(
      'title,authors,isbn,publisher,pubdate,series,series_index,tags,comments,rating,identifiers,location,format,condition',
    );
    expect(body).toContain('"Dune: Special ""40th"" Edition, Part 1"');
    expect(body).toContain('Frank Herbert');
    expect(body).toContain('9780441172719');
    expect(body).toContain('The Left Hand of Darkness,Ursula K. Le Guin');
  });

  it('exports both marked and legacy Books but never Music', () => {
    const [legacy, marked] = makeSampleBooks();
    const books: BookRecord[] = [legacy!, { ...marked!, mediaType: 'books' }];
    expect(generateCalibreCsv([...books, makeSampleMusic()])).toBe(generateCalibreCsv(books));
    expect(generateCalibreCsv([makeSampleMusic()])).toBe(generateCalibreCsv([]));
  });
});

describe('xlsxExporter', () => {
  it('generates a valid .xlsx buffer with frozen headers, filters, hyperlinks, and embedded images', async () => {
    const books = [...makeSampleBooks(), makeSampleMusic()];
    const media = makeSampleMedia();

    const buffer = await generateXlsxBuffer(books, media, {
      columns: ['title', 'authors', 'isbn13', 'externalUrl', 'notes'],
      includeThumbnails: true,
      includeImagePaths: false,
    });

    const loaded = new ExcelJS.Workbook();
    await loaded.xlsx.load(buffer);

    const sheet = loaded.getWorksheet('Catalog');
    expect(sheet).toBeDefined();
    expect(sheet!.views).toEqual([
      expect.objectContaining({ state: 'frozen', ySplit: 1 }),
    ]);
    expect(sheet!.autoFilter).toBe('A1:G1');

    // Header row: Cover, Barcode Image, Title, Authors, ISBN-13, External URL, Notes
    const headerValues = sheet!.getRow(1).values as (string | undefined)[];
    expect(headerValues.slice(1)).toEqual([
      'Cover',
      'Barcode Image',
      'Title',
      'Authors',
      'ISBN-13',
      'External URL',
      'Notes',
    ]);

    // Data rows
    expect(sheet!.getRow(2).getCell(3).value).toBe('Dune');
    expect(sheet!.getRow(2).getCell(4).value).toBe('Frank Herbert');
    expect(sheet!.getRow(2).getCell(5).value).toBe('9780441172719');
    expect(sheet!.getRow(2).getCell(6).value).toEqual({
      text: 'https://openlibrary.org/works/OL893415W',
      hyperlink: 'https://openlibrary.org/works/OL893415W',
    });
    expect(sheet!.getRow(3).getCell(3).value).toBe('The Left Hand of Darkness');
    expect(sheet!.rowCount).toBe(3);

    // Embedded coverThumb + barcodeThumb for book-1
    const images = sheet!.getImages();
    expect(images.length).toBe(2);
  });

  it('exports only Music with release metadata, inventory fields, and a text barcode', async () => {
    const music = makeSampleMusic();
    const buffer = await generateXlsxBuffer([...makeSampleBooks(), music], new Map(), {
      mediaType: 'music',
      includeThumbnails: false,
    });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const sheet = wb.getWorksheet('Catalog')!;
    const headers = (sheet.getRow(1).values as string[]).slice(1);
    expect(headers.slice(0, 5)).toEqual(['Title', 'Artist Credit', 'Format', 'Barcode', 'Release Date']);
    expect(headers).not.toContain('ISBN-13');
    expect(headers).not.toContain('Authors');
    expect(sheet.rowCount).toBe(2);
    const row = sheet.getRow(2);
    expect((row.values as string[]).slice(1, 6)).toEqual([
      music.title, music.artistCredit, music.musicFormat, '0012345678905', '2026-12',
    ]);
    expect(row.getCell(4).type).toBe(ExcelJS.ValueType.String);
    expect(row.getCell(headers.indexOf('Location') + 1).value).toBe(music.location);
    expect(row.getCell(headers.indexOf('Copies') + 1).value).toBe(2);
  });
});

describe('zipExporter', () => {
  it('bundles only Music records and their artwork with matching worksheet paths', async () => {
    const music = makeSampleMusic();
    const media = makeSampleMedia();
    const artwork = new Blob([TINY_PNG_BYTES], { type: 'image/png' });
    media.set(music.id, { bookId: music.id, coverImage: artwork, coverThumb: artwork });
    const zipBlob = await generateZipBundle([...makeSampleBooks(), music], media, {
      mediaType: 'music',
      columns: ['title', 'artistCredit', 'barcodeText', 'isbn13'],
    });
    const zip = await JSZip.loadAsync(await zipBlob.arrayBuffer());
    const coverPath = 'images/release-1/cover.png';
    expect(Object.values(zip.files).filter((file) => !file.dir).map((file) => file.name))
      .toEqual(['catalog.xlsx', coverPath]);
    expect(await zip.file(coverPath)!.async('uint8array')).toEqual(TINY_PNG_BYTES);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await zip.file('catalog.xlsx')!.async('arraybuffer'));
    const sheet = wb.getWorksheet('Catalog')!;
    const headers = (sheet.getRow(1).values as string[]).slice(1);
    expect(headers).toContain('Artist Credit');
    expect(headers).not.toContain('ISBN-13');
    expect(sheet.rowCount).toBe(2);
    expect(sheet.getRow(2).getCell(headers.indexOf('Barcode') + 1).value).toBe('0012345678905');
    expect(sheet.getRow(2).getCell(headers.indexOf('Cover Image Path') + 1).value).toBe(coverPath);
    expect(sheet.getImages()).toHaveLength(1);
  });

  it('generates a .zip bundle containing catalog.xlsx with image paths and full-res image files', async () => {
    const books = makeSampleBooks();
    const media = makeSampleMedia();

    const zipBlob = await generateZipBundle(books, media, {
      columns: ['title', 'isbn13'],
      includeThumbnails: true,
    });

    const zipBytes = await zipBlob.arrayBuffer();
    const zip = await JSZip.loadAsync(zipBytes);

    const fileNames = Object.keys(zip.files).filter((n) => !zip.files[n]!.dir);
    expect(fileNames).toContain('catalog.xlsx');
    expect(fileNames).toContain('images/9780441172719/cover.jpg');
    expect(fileNames).toContain('images/9780441172719/barcode.png');
    expect(fileNames).toContain('images/9780441172719/blurb.jpg');
    expect(fileNames).toContain('images/9780441172719/infopage.jpg');

    // Verify embedded catalog.xlsx has the relative image path columns
    const xlsxBytes = await zip.file('catalog.xlsx')!.async('arraybuffer');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBytes);
    const sheet = wb.getWorksheet('Catalog')!;
    const headers = (sheet.getRow(1).values as (string | undefined)[]).slice(1);
    expect(headers).toContain('Cover Image Path');
    expect(headers).toContain('Barcode Image Path');
    expect(headers).toContain('Blurb Image Path');
    expect(headers).toContain('Info Page Image Path');

    const coverPathColIdx = headers.indexOf('Cover Image Path') + 1;
    expect(sheet.getRow(2).getCell(coverPathColIdx).value).toBe(
      'images/9780441172719/cover.jpg',
    );
  });

  it('deduplicates folder names identically in catalog.xlsx and ZIP entries for duplicate ISBNs', async () => {
    const [first] = makeSampleBooks();
    const copy1: BookRecord = { ...first!, id: 'copy-aaaa1111-0000' };
    const copy2: BookRecord = { ...first!, id: 'copy-bbbb2222-0000' };
    const pngBlob = new Blob([TINY_PNG_BYTES], { type: 'image/png' });
    const jpgBlob = new Blob([TINY_PNG_BYTES], { type: 'image/jpeg' });

    const media = new Map<string, BookMedia>([
      [copy1.id, { bookId: copy1.id, coverImage: jpgBlob, coverThumb: pngBlob }],
      [copy2.id, { bookId: copy2.id, coverImage: jpgBlob, coverThumb: pngBlob }],
    ]);

    const zipBlob = await generateZipBundle([copy1, copy2], media, {
      columns: ['title', 'isbn13'],
      includeThumbnails: false,
    });

    const zip = await JSZip.loadAsync(await zipBlob.arrayBuffer());
    const fileNames = Object.keys(zip.files).filter((n) => !zip.files[n]!.dir);

    const expectedPath1 = 'images/9780441172719/cover.jpg';
    const expectedPath2 = 'images/9780441172719_copy-bbb/cover.jpg';

    expect(fileNames).toContain(expectedPath1);
    expect(fileNames).toContain(expectedPath2);

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await zip.file('catalog.xlsx')!.async('arraybuffer'));
    const sheet = wb.getWorksheet('Catalog')!;
    const headers = (sheet.getRow(1).values as (string | undefined)[]).slice(1);
    const coverPathColIdx = headers.indexOf('Cover Image Path') + 1;

    expect(sheet.getRow(2).getCell(coverPathColIdx).value).toBe(expectedPath1);
    expect(sheet.getRow(3).getCell(coverPathColIdx).value).toBe(expectedPath2);
  });
});
