export enum BarcodeFormat {
  EAN_13 = 'EAN_13',
  UPC_A = 'UPC_A',
  UPC_E = 'UPC_E',
  EAN_8 = 'EAN_8',
  CODE_128 = 'CODE_128',
  CODE_39 = 'CODE_39',
  CODABAR = 'CODABAR',
  ITF = 'ITF',
  QR_CODE = 'QR_CODE',
  DATA_MATRIX = 'DATA_MATRIX',
}

export type EnrichmentStatus =
  | 'pending'
  | 'enriched'
  | 'partial'
  | 'not_found'
  | 'manual';

export type BookFormat =
  | 'Hardcover'
  | 'Paperback'
  | 'Mass Market'
  | 'Board Book'
  | 'Comic/Graphic'
  | 'Other';

export type BookCondition =
  | 'New'
  | 'Like New'
  | 'Very Good'
  | 'Good'
  | 'Acceptable'
  | 'Worn';

export type ReadStatus = 'Unread' | 'Reading' | 'Read' | 'DNF';

export type RatingSource = 'custom_api' | 'google_books' | 'open_library';

export type CatalogKind = 'books' | 'music';

export const MUSIC_FORMATS = ['Vinyl', 'Cassette', 'CD'] as const;
export type MusicFormat = (typeof MUSIC_FORMATS)[number];

export interface BookRecord {
  id: string;
  mediaType?: CatalogKind;
  artistCredit?: string;
  musicFormat?: MusicFormat;
  isbn13?: string;
  isbn10?: string;
  barcodeText?: string;
  barcodeFormat?: BarcodeFormat;
  title: string;
  subtitle?: string;
  authors: string[];
  series?: string;
  seriesIndex?: number;
  publisher?: string;
  publishedDate?: string;
  edition?: string;
  language?: string;
  pageCount?: number;
  description?: string;
  genres: string[];
  tags: string[];
  ratingExternal?: number;
  ratingCount?: number;
  ratingSource?: RatingSource;
  identifiers: Record<string, string>;
  externalUrl?: string;
  location?: string;
  format?: BookFormat;
  condition?: BookCondition;
  readStatus: ReadStatus;
  personalRating?: number;
  lentTo?: string;
  notes?: string;
  copyCount: number;
  ocrRawText?: string;
  enrichmentStatus: EnrichmentStatus;
  userEditedFields: string[];
  createdAt: string;
  updatedAt: string;
}

export function getCatalogKind(record: Pick<BookRecord, 'mediaType'>): CatalogKind {
  return record.mediaType === 'music' ? 'music' : 'books';
}

export interface BookMedia {
  bookId: string;
  coverImage?: Blob;
  coverThumb?: Blob;
  barcodeImage?: Blob;
  barcodeThumb?: Blob;
  blurbImage?: Blob;
  infoPageImage?: Blob;
}

export interface BookWithMedia {
  book: BookRecord;
  media?: BookMedia;
}
