import ExcelJS from 'exceljs';
import type { BookMedia, BookRecord, CatalogKind } from '../types/book';
import {
  buildBookImageFolderMap,
  filterExportRecords,
  getBookImageFolderName,
  resolveExportColumns,
  type ExportColumnDef,
} from './exportColumns';

export interface XlsxExportOptions {
  /** Export scope (default: Books, including unmarked records). */
  mediaType?: CatalogKind;
  /** Column IDs in the selected scope. Defaults to `defaultEnabled` columns. */
  columns?: string[];
  /** Include `coverThumb` and `barcodeThumb` embedded images (default: true). */
  includeThumbnails?: boolean;
  /** Optional cover thumbnail dimensions in pixels (defaults to 54x76). */
  coverThumbSize?: { width: number; height: number };
  /** Add relative `images/<folder>/...` columns for `.zip` bundles (default: false). */
  includeImagePaths?: boolean;
  /** Precomputed `bookId -> uniqueFolderName` map shared with ZIP writer. */
  imageFolderMap?: Map<string, string>;
  /** Optional worksheet name (default: 'Catalog'). */
  sheetName?: string;
  /** Optional progress callback `(processedBooks, totalBooks)`. */
  onProgress?: (done: number, total: number) => void;
}

const THUMB_COVER_PX = { width: 54, height: 76 };
const THUMB_BARCODE_PX = { width: 88, height: 48 };
// Excel row height is in points (1 px ≈ 0.75 pt). Leave generous padding so thumbs never overlap.
const IMAGE_ROW_HEIGHT_PT = 64;

function detectImageExtension(blob: Blob): 'jpeg' | 'png' | 'gif' {
  const mime = blob.type.toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('gif')) return 'gif';
  return 'jpeg';
}

export function getMediaExtension(blob: Blob | undefined, fallback: 'jpg' | 'png'): string {
  if (!blob) return fallback;
  const mime = blob.type.toLowerCase();
  if (mime.includes('png')) return 'png';
  if (mime.includes('webp')) return 'webp';
  if (mime.includes('gif')) return 'gif';
  if (mime.includes('jpeg') || mime.includes('jpg')) return 'jpg';
  return fallback;
}

async function blobToUint8Array(blob: Blob): Promise<Uint8Array> {
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

function getColumnLetter(colNumber1Based: number): string {
  let n = colNumber1Based;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export async function generateXlsxBuffer(
  records: BookRecord[],
  mediaMap: Map<string, BookMedia>,
  options: XlsxExportOptions = {},
): Promise<ArrayBuffer> {
  const mediaType = options.mediaType ?? 'books';
  const books = filterExportRecords(records, mediaType);
  const includeThumbnails = options.includeThumbnails ?? true;
  const includeImagePaths = options.includeImagePaths ?? false;
  const selectedCols = resolveExportColumns(options.columns, mediaType);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Librarin';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(options.sheetName ?? 'Catalog', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  type SheetColMeta =
    | { kind: 'thumb'; key: 'coverThumb' | 'barcodeThumb'; header: string; width: number }
    | { kind: 'field'; def: ExportColumnDef }
    | {
        kind: 'imagePath';
        key: 'coverPath' | 'barcodePath' | 'blurbPath' | 'infoPagePath';
        header: string;
        width: number;
      };

  const sheetColumns: SheetColMeta[] = [];

  if (includeThumbnails) {
    sheetColumns.push(
      { kind: 'thumb', key: 'coverThumb', header: 'Cover', width: 11 },
      { kind: 'thumb', key: 'barcodeThumb', header: 'Barcode Image', width: 15 },
    );
  }

  for (const def of selectedCols) {
    sheetColumns.push({ kind: 'field', def });
  }

  if (includeImagePaths) {
    sheetColumns.push(
      { kind: 'imagePath', key: 'coverPath', header: 'Cover Image Path', width: 30 },
      { kind: 'imagePath', key: 'barcodePath', header: 'Barcode Image Path', width: 30 },
      { kind: 'imagePath', key: 'blurbPath', header: 'Blurb Image Path', width: 30 },
      { kind: 'imagePath', key: 'infoPagePath', header: 'Info Page Image Path', width: 30 },
    );
  }

  sheet.columns = sheetColumns.map((col, idx) => ({
    header: col.kind === 'field' ? col.def.header : col.header,
    key: `col_${idx}`,
    width:
      col.kind === 'field'
        ? (col.def.width ?? 18)
        : col.width,
  }));

  // Style header row
  const headerRow = sheet.getRow(1);
  headerRow.height = 24;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFAF7F2' }, size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF8B2635' },
    };
    cell.alignment = { vertical: 'middle', horizontal: 'left' };
    cell.border = {
      bottom: { style: 'thin', color: { argb: 'FF1F1B18' } },
    };
  });

  const coverColIdx0 = sheetColumns.findIndex(
    (c) => c.kind === 'thumb' && c.key === 'coverThumb',
  );
  const barcodeColIdx0 = sheetColumns.findIndex(
    (c) => c.kind === 'thumb' && c.key === 'barcodeThumb',
  );

  const imageFolderMap = includeImagePaths
    ? (options.imageFolderMap ?? buildBookImageFolderMap(books))
    : undefined;

  for (let i = 0; i < books.length; i++) {
    const book = books[i]!;
    const media = mediaMap.get(book.id);
    const folder = includeImagePaths
      ? (imageFolderMap?.get(book.id) ?? getBookImageFolderName(book))
      : '';

    const rowValues: (string | number | { text: string; hyperlink: string } | null)[] =
      sheetColumns.map((col) => {
        if (col.kind === 'thumb') {
          return '';
        }
        if (col.kind === 'field') {
          const val = col.def.getValue(book);
          if (
            col.def.id === 'externalUrl' &&
            typeof val === 'string' &&
            /^https?:\/\//i.test(val)
          ) {
            return { text: val, hyperlink: val };
          }
          return val !== undefined && val !== '' ? val : null;
        }
        // imagePath columns
        if (!media) return null;
        if (col.key === 'coverPath' && (media.coverImage || media.coverThumb)) {
          const blob = media.coverImage ?? media.coverThumb;
          return `images/${folder}/cover.${getMediaExtension(blob, 'jpg')}`;
        }
        if (col.key === 'barcodePath' && (media.barcodeImage || media.barcodeThumb)) {
          const blob = media.barcodeImage ?? media.barcodeThumb;
          return `images/${folder}/barcode.${getMediaExtension(blob, 'png')}`;
        }
        if (col.key === 'blurbPath' && media.blurbImage) {
          return `images/${folder}/blurb.${getMediaExtension(media.blurbImage, 'jpg')}`;
        }
        if (col.key === 'infoPagePath' && media.infoPageImage) {
          return `images/${folder}/infopage.${getMediaExtension(media.infoPageImage, 'jpg')}`;
        }
        return null;
      });

    const excelRow = sheet.addRow(rowValues);
    const rowIndex1Based = excelRow.number;
    const rowIndex0Based = rowIndex1Based - 1;

    const hasAnyThumb =
      includeThumbnails && Boolean(media?.coverThumb || media?.barcodeThumb);
    const coverExtPx = options.coverThumbSize ?? THUMB_COVER_PX;
    if (hasAnyThumb) {
      excelRow.height = Math.max(
        IMAGE_ROW_HEIGHT_PT,
        Math.round(coverExtPx.height * 0.78) + 6,
      );
    }

    sheetColumns.forEach((col, colIdx0) => {
      const cell = excelRow.getCell(colIdx0 + 1);
      if (col.kind === 'field' && col.def.wrapText) {
        cell.alignment = { vertical: 'top', wrapText: true };
      } else {
        cell.alignment = { vertical: 'top' };
      }

      if (
        col.kind === 'field' &&
        col.def.id === 'externalUrl' &&
        typeof cell.value === 'object' &&
        cell.value !== null &&
        'hyperlink' in cell.value
      ) {
        cell.font = { color: { argb: 'FF1155CC' }, underline: true };
      }
    });

    if (includeThumbnails && media) {
      if (coverColIdx0 >= 0 && media.coverThumb) {
        const bytes = await blobToUint8Array(media.coverThumb);
        const imageId = workbook.addImage({
          buffer: bytes as unknown as ExcelJS.Buffer,
          extension: detectImageExtension(media.coverThumb),
        });
        sheet.addImage(imageId, {
          tl: { col: coverColIdx0 + 0.1, row: rowIndex0Based + 0.08 } as unknown as ExcelJS.Anchor,
          ext: coverExtPx,
          editAs: 'oneCell',
        });
      }

      if (barcodeColIdx0 >= 0 && media.barcodeThumb) {
        const bytes = await blobToUint8Array(media.barcodeThumb);
        const imageId = workbook.addImage({
          buffer: bytes as unknown as ExcelJS.Buffer,
          extension: detectImageExtension(media.barcodeThumb),
        });
        sheet.addImage(imageId, {
          tl: { col: barcodeColIdx0 + 0.1, row: rowIndex0Based + 0.15 } as unknown as ExcelJS.Anchor,
          ext: THUMB_BARCODE_PX,
          editAs: 'oneCell',
        });
      }
    }

    options.onProgress?.(i + 1, books.length);
  }

  if (sheetColumns.length > 0) {
    const lastColLetter = getColumnLetter(sheetColumns.length);
    sheet.autoFilter = `A1:${lastColLetter}1`;
  }

  const out = await workbook.xlsx.writeBuffer();
  if (out instanceof ArrayBuffer) {
    return out;
  }
  const view = new Uint8Array(out as ArrayBufferLike);
  return view.slice().buffer;
}
