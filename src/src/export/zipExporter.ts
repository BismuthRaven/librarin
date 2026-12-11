import JSZip from 'jszip';
import type { BookMedia, BookRecord } from '../types/book';
import {
  buildBookImageFolderMap,
  filterExportRecords,
  getBookImageFolderName,
} from './exportColumns';
import {
  generateXlsxBuffer,
  getMediaExtension,
  type XlsxExportOptions,
} from './xlsxExporter';

export interface ZipExportOptions extends XlsxExportOptions {
  /** Filename for the spreadsheet inside the ZIP (default: 'catalog.xlsx'). */
  xlsxFilename?: string;
}

export async function generateZipBundle(
  records: BookRecord[],
  mediaMap: Map<string, BookMedia>,
  options: ZipExportOptions = {},
): Promise<Blob> {
  const books = filterExportRecords(records, options.mediaType ?? 'books');
  const totalSteps = books.length * 2 + 1;
  let completed = 0;
  const imageFolderMap =
    options.imageFolderMap ?? buildBookImageFolderMap(books);

  const xlsxBuffer = await generateXlsxBuffer(books, mediaMap, {
    ...options,
    includeImagePaths: true,
    imageFolderMap,
    onProgress: (done) => {
      completed = done;
      options.onProgress?.(completed, totalSteps);
    },
  });

  const zip = new JSZip();
  zip.file(options.xlsxFilename ?? 'catalog.xlsx', xlsxBuffer);

  for (let i = 0; i < books.length; i++) {
    const book = books[i]!;
    const media = mediaMap.get(book.id);

    if (media) {
      const folder =
        imageFolderMap.get(book.id) ?? getBookImageFolderName(book);

      const coverBlob = media.coverImage ?? media.coverThumb;
      if (coverBlob) {
        const ext = getMediaExtension(coverBlob, 'jpg');
        zip.file(`images/${folder}/cover.${ext}`, coverBlob);
      }

      const barcodeBlob = media.barcodeImage ?? media.barcodeThumb;
      if (barcodeBlob) {
        const ext = getMediaExtension(barcodeBlob, 'png');
        zip.file(`images/${folder}/barcode.${ext}`, barcodeBlob);
      }

      if (media.blurbImage) {
        const ext = getMediaExtension(media.blurbImage, 'jpg');
        zip.file(`images/${folder}/blurb.${ext}`, media.blurbImage);
      }

      if (media.infoPageImage) {
        const ext = getMediaExtension(media.infoPageImage, 'jpg');
        zip.file(`images/${folder}/infopage.${ext}`, media.infoPageImage);
      }
    }

    completed = books.length + i + 1;
    options.onProgress?.(completed, totalSteps);
  }

  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  options.onProgress?.(totalSteps, totalSteps);
  return blob;
}
