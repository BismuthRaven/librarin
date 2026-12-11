import type {
  ReadInputBarcodeFormat,
  ReadOutputBarcodeFormat,
} from 'zxing-wasm/reader';
import { BarcodeFormat } from '../types/book';

const RETAIL_BARCODE_LENGTHS = {
  [BarcodeFormat.EAN_13]: 13,
  [BarcodeFormat.UPC_A]: 12,
  [BarcodeFormat.UPC_E]: 8,
  [BarcodeFormat.EAN_8]: 8,
} satisfies Partial<Record<BarcodeFormat, number>>;

export const RETAIL_BARCODE_FORMATS = Object.keys(RETAIL_BARCODE_LENGTHS) as BarcodeFormat[];

export function retailBarcodeVariants(value: string): string[] {
  const barcode = value.trim();
  if (!/^(?:\d{8}|\d{12}|\d{13})$/.test(barcode)) return [];
  if (barcode.length === 12) return [barcode, `0${barcode}`];
  if (barcode.length === 13 && barcode.startsWith('0')) return [barcode, barcode.slice(1)];
  return [barcode];
}

export function isRetailBarcode(text: string, format: BarcodeFormat): boolean {
  const lengths: Partial<Record<BarcodeFormat, number>> = RETAIL_BARCODE_LENGTHS;
  return /^\d+$/.test(text) && text.length === lengths[format];
}

export const SUPPORTED_BARCODE_FORMATS: readonly BarcodeFormat[] = [
  BarcodeFormat.EAN_13,
  BarcodeFormat.UPC_A,
  BarcodeFormat.UPC_E,
  BarcodeFormat.EAN_8,
  BarcodeFormat.CODE_128,
  BarcodeFormat.CODE_39,
  BarcodeFormat.CODABAR,
  BarcodeFormat.ITF,
  BarcodeFormat.QR_CODE,
  BarcodeFormat.DATA_MATRIX,
];

export const ZXING_BARCODE_FORMAT_MAP: Record<
  BarcodeFormat,
  ReadInputBarcodeFormat
> = {
  [BarcodeFormat.EAN_13]: 'EAN13',
  [BarcodeFormat.UPC_A]: 'UPCA',
  [BarcodeFormat.UPC_E]: 'UPCE',
  [BarcodeFormat.EAN_8]: 'EAN8',
  [BarcodeFormat.CODE_128]: 'Code128',
  [BarcodeFormat.CODE_39]: 'Code39',
  [BarcodeFormat.CODABAR]: 'Codabar',
  [BarcodeFormat.ITF]: 'ITF',
  [BarcodeFormat.QR_CODE]: 'QRCode',
  [BarcodeFormat.DATA_MATRIX]: 'DataMatrix',
};

export const ALL_ZXING_READER_FORMATS: ReadInputBarcodeFormat[] =
  SUPPORTED_BARCODE_FORMATS.map((fmt) => ZXING_BARCODE_FORMAT_MAP[fmt]);

const ZXING_TO_BARCODE_FORMAT: Record<string, BarcodeFormat> = {
  EAN13: BarcodeFormat.EAN_13,
  'EAN-13': BarcodeFormat.EAN_13,
  ISBN: BarcodeFormat.EAN_13,
  UPCA: BarcodeFormat.UPC_A,
  'UPC-A': BarcodeFormat.UPC_A,
  UPCE: BarcodeFormat.UPC_E,
  'UPC-E': BarcodeFormat.UPC_E,
  EAN8: BarcodeFormat.EAN_8,
  'EAN-8': BarcodeFormat.EAN_8,
  Code128: BarcodeFormat.CODE_128,
  'Code 128': BarcodeFormat.CODE_128,
  Code39: BarcodeFormat.CODE_39,
  Code39Std: BarcodeFormat.CODE_39,
  Code39Ext: BarcodeFormat.CODE_39,
  'Code 39': BarcodeFormat.CODE_39,
  Codabar: BarcodeFormat.CODABAR,
  ITF: BarcodeFormat.ITF,
  ITF14: BarcodeFormat.ITF,
  'ITF-14': BarcodeFormat.ITF,
  QRCode: BarcodeFormat.QR_CODE,
  QRCodeModel1: BarcodeFormat.QR_CODE,
  QRCodeModel2: BarcodeFormat.QR_CODE,
  'QR Code': BarcodeFormat.QR_CODE,
  DataMatrix: BarcodeFormat.DATA_MATRIX,
  'Data Matrix': BarcodeFormat.DATA_MATRIX,
};

export function toZXingFormats(
  formats?: readonly BarcodeFormat[],
): ReadInputBarcodeFormat[] {
  if (!formats || formats.length === 0) {
    return [...ALL_ZXING_READER_FORMATS];
  }
  return formats.map((fmt) => ZXING_BARCODE_FORMAT_MAP[fmt]);
}

export function fromZXingFormat(
  format: ReadOutputBarcodeFormat | string,
): BarcodeFormat | null {
  return ZXING_TO_BARCODE_FORMAT[format] ?? null;
}
