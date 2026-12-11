import type { BarcodeFormat, CatalogKind } from '../types/book';
import { assetUrl } from '../utils/assets';
import { parseBookBarcode, type ParsedBarcode } from '../utils/isbn';
import type {
  BarcodePosition,
  BarcodeWorkerRequest,
  BarcodeWorkerResponse,
  DetectedBarcode,
} from '../workers/barcode.worker';
import { isRetailBarcode, RETAIL_BARCODE_FORMATS } from './barcodeFormats';

export type { BarcodePosition, DetectedBarcode };

export interface ConfirmedBarcode extends ParsedBarcode {
  position: BarcodePosition;
}

function selectBarcode(
  detections: readonly DetectedBarcode[],
  mediaType: CatalogKind,
  preferIsbn: boolean,
): ConfirmedBarcode | null {
  let first: ConfirmedBarcode | null = null;
  for (const { text, format, position } of detections) {
    if (mediaType === 'music') {
      const barcodeText = text.trim();
      if (isRetailBarcode(barcodeText, format)) {
        return { barcodeText, barcodeFormat: format, position };
      }
      continue;
    }

    const parsed = parseBookBarcode(text, format);
    if (!preferIsbn || parsed.isbn13 || parsed.isbn10) return { ...parsed, position };
    first ??= { ...parsed, position };
  }
  return first;
}

export class BarcodeDebouncer {
  private requiredFrames: number;
  private lastKey: string | null = null;
  private consecutiveCount = 0;

  constructor(requiredFrames = 2, private readonly mediaType: CatalogKind = 'books') {
    if (requiredFrames < 1) {
      throw new Error('requiredFrames must be at least 1');
    }
    this.requiredFrames = requiredFrames;
  }

  push(detections: readonly DetectedBarcode[]): ConfirmedBarcode | null {
    const chosen = selectBarcode(detections, this.mediaType, true);
    if (!chosen) {
      this.reset();
      return null;
    }

    const key = `${chosen.barcodeFormat}:${chosen.isbn13 ?? chosen.barcodeText}`;
    if (key === this.lastKey) {
      this.consecutiveCount += 1;
    } else {
      this.lastKey = key;
      this.consecutiveCount = 1;
    }

    return this.consecutiveCount >= this.requiredFrames ? chosen : null;
  }

  reset(): void {
    this.lastKey = null;
    this.consecutiveCount = 0;
  }
}

export function cropBarcodeRegion(
  imageData: ImageData,
  position: BarcodePosition,
  paddingPx = 16,
): ImageData {
  const xs = [
    position.topLeft.x,
    position.topRight.x,
    position.bottomLeft.x,
    position.bottomRight.x,
  ];
  const ys = [
    position.topLeft.y,
    position.topRight.y,
    position.bottomLeft.y,
    position.bottomRight.y,
  ];

  const minX = Math.max(0, Math.floor(Math.min(...xs)) - paddingPx);
  const minY = Math.max(0, Math.floor(Math.min(...ys)) - paddingPx);
  const maxX = Math.min(
    imageData.width,
    Math.ceil(Math.max(...xs)) + paddingPx,
  );
  const maxY = Math.min(
    imageData.height,
    Math.ceil(Math.max(...ys)) + paddingPx,
  );

  const cropWidth = Math.max(1, maxX - minX);
  const cropHeight = Math.max(1, maxY - minY);
  const cropped = new Uint8ClampedArray(cropWidth * cropHeight * 4);

  const src = imageData.data;
  const srcStride = imageData.width * 4;
  const dstStride = cropWidth * 4;

  for (let row = 0; row < cropHeight; row++) {
    const srcOffset = (minY + row) * srcStride + minX * 4;
    const dstOffset = row * dstStride;
    cropped.set(src.subarray(srcOffset, srcOffset + dstStride), dstOffset);
  }

  if (typeof ImageData !== 'undefined') {
    return new ImageData(cropped, cropWidth, cropHeight);
  }
  return {
    data: cropped,
    width: cropWidth,
    height: cropHeight,
    colorSpace: 'srgb',
  } as ImageData;
}

interface PendingRequest {
  resolve: (response: BarcodeWorkerResponse) => void;
  reject: (error: Error) => void;
}

export class BarcodeClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private disposed = false;
  private initPromise: Promise<void> | null = null;
  private readonly wasmUrl: string;
  private readonly debouncer: BarcodeDebouncer;
  private readonly mediaType: CatalogKind;

  constructor(options?: {
    worker?: Worker;
    wasmUrl?: string;
    confirmFrames?: number;
    mediaType?: CatalogKind;
  }) {
    this.wasmUrl =
      options?.wasmUrl ??
      new URL(
        assetUrl('wasm/zxing_reader.wasm'),
        typeof window !== 'undefined' ? window.location.href : 'http://localhost/',
      ).href;

    this.mediaType = options?.mediaType ?? 'books';
    this.debouncer = new BarcodeDebouncer(options?.confirmFrames ?? 2, this.mediaType);

    this.worker =
      options?.worker ??
      new Worker(new URL('../workers/barcode.worker.ts', import.meta.url), {
        type: 'module',
      });

    this.worker.onmessage = (event: MessageEvent<BarcodeWorkerResponse>) => {
      const msg = event.data;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);

      if (msg.type === 'error') {
        entry.reject(new Error(msg.message));
      } else {
        entry.resolve(msg);
      }
    };

    this.worker.onerror = (event) => {
      const err = new Error(event.message || 'Barcode worker failed.');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    };
  }

  private send(
    request: BarcodeWorkerRequest,
    transfer: Transferable[] = [],
  ): Promise<BarcodeWorkerResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('BarcodeClient has been disposed.'));
    }

    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      this.worker.postMessage(request, transfer);
    });
  }

  async init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.send({
        id: this.nextId++,
        type: 'init',
        wasmUrl: this.wasmUrl,
      }).then(() => undefined);
    }
    return this.initPromise;
  }

  async decodeFrame(
    imageData: ImageData,
    options: {
      formats?: BarcodeFormat[];
      transferBuffer?: boolean;
    } = {},
  ): Promise<DetectedBarcode[]> {
    await this.init();

    const bufferCopy = options.transferBuffer
      ? imageData.data.buffer
      : imageData.data.buffer.slice(
          imageData.data.byteOffset,
          imageData.data.byteOffset + imageData.data.byteLength,
        );

    const response = await this.send(
      {
        id: this.nextId++,
        type: 'decode',
        rgbaBuffer: bufferCopy,
        width: imageData.width,
        height: imageData.height,
        formats: this.mediaType === 'music' ? RETAIL_BARCODE_FORMATS : options.formats,
      },
      [bufferCopy],
    );

    if (response.type !== 'decodeResult') {
      throw new Error(`Unexpected response type: ${response.type}`);
    }

    return response.results;
  }

  async decodeBarcode(imageData: ImageData): Promise<ConfirmedBarcode | null> {
    return selectBarcode(await this.decodeFrame(imageData), this.mediaType, false);
  }

  async scanFrame(
    imageData: ImageData,
    options: {
      formats?: BarcodeFormat[];
      transferBuffer?: boolean;
    } = {},
  ): Promise<ConfirmedBarcode | null> {
    const detections = await this.decodeFrame(imageData, options);
    return this.debouncer.push(detections);
  }

  resetDebouncer(): void {
    this.debouncer.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, entry] of this.pending) {
      entry.reject(new Error('BarcodeClient disposed.'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}
