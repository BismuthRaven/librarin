import { describe, expect, it, vi } from 'vitest';
import { BarcodeFormat } from '../../types/book';
import {
  BarcodeClient,
  BarcodeDebouncer,
  cropBarcodeRegion,
  type BarcodePosition,
  type DetectedBarcode,
} from '../barcodeClient';
import {
  ALL_ZXING_READER_FORMATS,
  fromZXingFormat,
  SUPPORTED_BARCODE_FORMATS,
  toZXingFormats,
} from '../barcodeFormats';

const SAMPLE_POSITION: BarcodePosition = {
  topLeft: { x: 10, y: 20 },
  topRight: { x: 50, y: 20 },
  bottomLeft: { x: 10, y: 40 },
  bottomRight: { x: 50, y: 40 },
};

function makeDetection(
  text: string,
  format: BarcodeFormat,
  position: BarcodePosition = SAMPLE_POSITION,
): DetectedBarcode {
  return { text, format, position };
}

describe('barcodeFormats', () => {
  it('maps all 10 required BarcodeFormat values to zxing-wasm formats and back', () => {
    expect(SUPPORTED_BARCODE_FORMATS).toHaveLength(10);
    expect(ALL_ZXING_READER_FORMATS).toHaveLength(10);

    for (const fmt of SUPPORTED_BARCODE_FORMATS) {
      const [zxingFmt] = toZXingFormats([fmt]);
      expect(zxingFmt).toBeDefined();
      expect(fromZXingFormat(zxingFmt!)).toBe(fmt);
    }
  });
});

describe('BarcodeDebouncer', () => {
  it('requires 2 consecutive matching frames before confirming', () => {
    const debouncer = new BarcodeDebouncer(2);

    const frame1 = debouncer.push([
      makeDetection('9780143127741', BarcodeFormat.EAN_13),
    ]);
    expect(frame1).toBeNull();

    const frame2 = debouncer.push([
      makeDetection('9780143127741', BarcodeFormat.EAN_13),
    ]);
    expect(frame2).not.toBeNull();
    expect(frame2?.isbn13).toBe('9780143127741');
    expect(frame2?.isbn10).toBe('0143127748');
    expect(frame2?.barcodeFormat).toBe(BarcodeFormat.EAN_13);
    expect(frame2?.position).toEqual(SAMPLE_POSITION);
  });

  it('resets streak on empty frame or different barcode', () => {
    const debouncer = new BarcodeDebouncer(2);

    expect(
      debouncer.push([makeDetection('9780143127741', BarcodeFormat.EAN_13)]),
    ).toBeNull();

    // Empty frame breaks the streak
    expect(debouncer.push([])).toBeNull();

    expect(
      debouncer.push([makeDetection('9780143127741', BarcodeFormat.EAN_13)]),
    ).toBeNull();

    // Different barcode resets to count 1
    expect(
      debouncer.push([makeDetection('9780306406157', BarcodeFormat.EAN_13)]),
    ).toBeNull();

    const confirmed = debouncer.push([
      makeDetection('9780306406157', BarcodeFormat.EAN_13),
    ]);
    expect(confirmed?.isbn13).toBe('9780306406157');
  });

  it('handles EAN-13 + EAN-5 price add-on barcodes cleanly', () => {
    const debouncer = new BarcodeDebouncer(2);

    expect(
      debouncer.push([
        makeDetection('9780143127741 51600', BarcodeFormat.EAN_13),
      ]),
    ).toBeNull();

    // Even if the add-on spacing differs or drops on the next frame, the normalized ISBN-13 matches
    const confirmed = debouncer.push([
      makeDetection('9780143127741', BarcodeFormat.EAN_13),
    ]);
    expect(confirmed).not.toBeNull();
    expect(confirmed?.isbn13).toBe('9780143127741');
    expect(confirmed?.isbn10).toBe('0143127748');
  });

  it('prefers an ISBN-bearing barcode when multiple barcodes are in frame', () => {
    const debouncer = new BarcodeDebouncer(2);

    const detections = [
      makeDetection('PRICE-51600', BarcodeFormat.CODE_128),
      makeDetection('9780143127741', BarcodeFormat.EAN_13),
    ];

    expect(debouncer.push(detections)).toBeNull();
    const confirmed = debouncer.push(detections);
    expect(confirmed?.isbn13).toBe('9780143127741');
    expect(confirmed?.barcodeFormat).toBe(BarcodeFormat.EAN_13);
  });

  it('supports non-ISBN barcode formats such as QR Code', () => {
    const debouncer = new BarcodeDebouncer(2);

    expect(
      debouncer.push([
        makeDetection('https://example.org/book/42', BarcodeFormat.QR_CODE),
      ]),
    ).toBeNull();

    const confirmed = debouncer.push([
      makeDetection('https://example.org/book/42', BarcodeFormat.QR_CODE),
    ]);
    expect(confirmed).not.toBeNull();
    expect(confirmed?.barcodeText).toBe('https://example.org/book/42');
    expect(confirmed?.barcodeFormat).toBe(BarcodeFormat.QR_CODE);
    expect(confirmed?.isbn13).toBeUndefined();
  });

  it('confirms only retail formats in Music and never derives an ISBN', () => {
    const debouncer = new BarcodeDebouncer(2, 'music');
    const qr = makeDetection('012345678905', BarcodeFormat.QR_CODE);
    const upc = makeDetection('012345678905', BarcodeFormat.UPC_A);
    const ean = makeDetection('9780143127741', BarcodeFormat.EAN_13);

    expect(debouncer.push([qr, upc, ean])).toBeNull();
    expect(debouncer.push([qr])).toBeNull();
    expect(debouncer.push([qr, upc, ean])).toBeNull();
    expect(debouncer.push([qr, upc, ean])).toEqual({
      barcodeText: upc.text, barcodeFormat: upc.format, position: upc.position,
    });
    expect(debouncer.push([ean])).toBeNull();
    expect(debouncer.push([ean])).toEqual({
      barcodeText: ean.text, barcodeFormat: ean.format, position: ean.position,
    });
  });
});

describe('manual barcode decode', () => {
  it('uses the first retail detection in a single frame for Music', async () => {
    const client = new BarcodeClient({ worker: {} as Worker, wasmUrl: 'test', mediaType: 'music' });
    vi.spyOn(client, 'decodeFrame').mockResolvedValue([
      makeDetection('012345678905', BarcodeFormat.CODE_128),
      makeDetection('012345678905', BarcodeFormat.UPC_A),
    ]);

    expect(await client.decodeBarcode({} as ImageData)).toEqual({
      barcodeText: '012345678905', barcodeFormat: BarcodeFormat.UPC_A, position: SAMPLE_POSITION,
    });
  });
});

describe('cropBarcodeRegion', () => {
  it('crops the bounding box with padding clamped to image dimensions', () => {
    const width = 100;
    const height = 80;
    const data = new Uint8ClampedArray(width * height * 4);

    // Mark pixel (25, 30) with a distinct RGBA value
    const markOffset = (30 * width + 25) * 4;
    data[markOffset] = 200;
    data[markOffset + 1] = 100;
    data[markOffset + 2] = 50;
    data[markOffset + 3] = 255;

    const imageData = {
      data,
      width,
      height,
      colorSpace: 'srgb',
    } as ImageData;

    const cropped = cropBarcodeRegion(imageData, SAMPLE_POSITION, 10);
    // minX = max(0, 10 - 10) = 0, maxX = min(100, 50 + 10) = 60 -> width 60
    // minY = max(0, 20 - 10) = 10, maxY = min(80, 40 + 10) = 50 -> height 40
    expect(cropped.width).toBe(60);
    expect(cropped.height).toBe(40);

    // Pixel (25, 30) in source is at (25 - 0, 30 - 10) = (25, 20) in crop
    const croppedOffset = (20 * cropped.width + 25) * 4;
    expect(cropped.data[croppedOffset]).toBe(200);
    expect(cropped.data[croppedOffset + 1]).toBe(100);
    expect(cropped.data[croppedOffset + 2]).toBe(50);
    expect(cropped.data[croppedOffset + 3]).toBe(255);
  });
});
