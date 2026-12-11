import { assetUrl } from '../utils/assets';
import type {
  OcrLineResult,
  OcrWorkerAssetPaths,
  OcrWorkerRequest,
  OcrWorkerResponse,
} from '../workers/ocr.worker';

export type { OcrLineResult, OcrWorkerAssetPaths };

export interface OcrRecognitionResult {
  text: string;
  confidence: number;
  lines: OcrLineResult[];
}

export interface OcrWorkerLike {
  postMessage(message: OcrWorkerRequest, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<OcrWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
}

export interface OcrServiceOptions {
  paths?: Partial<OcrWorkerAssetPaths>;
  createWorkerFn?: () => OcrWorkerLike;
  blobToImageDataFn?: (blob: Blob) => Promise<ImageData>;
}

function isImageData(input: Blob | ImageData): input is ImageData {
  return (
    !(input instanceof Blob) &&
    typeof input === 'object' &&
    input !== null &&
    'data' in input &&
    'width' in input &&
    'height' in input
  );
}

export function getLocalOcrAssetPaths(): OcrWorkerAssetPaths {
  const baseHref =
    typeof window !== 'undefined' ? window.location.href : 'http://localhost/';

  const baseDir = new URL(assetUrl('ocr/'), baseHref).href;
  return {
    wasmBasePath: baseDir,
    detModelUrl: new URL(assetUrl('ocr/det.onnx'), baseHref).href,
    recModelUrl: new URL(assetUrl('ocr/rec.onnx'), baseHref).href,
    dictUrl: new URL(assetUrl('ocr/dict.txt'), baseHref).href,
  };
}

async function defaultBlobToImageData(blob: Blob): Promise<ImageData> {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('createImageBitmap is unavailable to decode OCR image.');
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const width = bitmap.width;
    const height = bitmap.height;
    if (width <= 0 || height <= 0) {
      throw new Error('Decoded OCR image has empty dimensions.');
    }

    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        throw new Error('Could not initialize OffscreenCanvas 2D context.');
      }
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, width, height);
    }

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx =
        canvas.getContext('2d', { willReadFrequently: true }) ??
        canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not initialize HTMLCanvasElement 2D context.');
      }
      ctx.drawImage(bitmap, 0, 0);
      return ctx.getImageData(0, 0, width, height);
    }

    throw new Error('No Canvas implementation available to decode OCR image.');
  } finally {
    bitmap.close?.();
  }
}

function defaultCreateWorker(): OcrWorkerLike {
  return new Worker(new URL('../workers/ocr.worker.ts', import.meta.url), {
    type: 'module',
  }) as unknown as OcrWorkerLike;
}

export class OcrService {
  private readonly customPaths?: Partial<OcrWorkerAssetPaths>;
  private readonly createWorkerFn: () => OcrWorkerLike;
  private readonly blobToImageDataFn: (blob: Blob) => Promise<ImageData>;

  private worker: OcrWorkerLike | null = null;
  private nextRequestId = 1;
  private pending = new Map<
    number,
    {
      resolve: (res: OcrWorkerResponse) => void;
      reject: (err: Error) => void;
    }
  >();
  private queueTail: Promise<void> = Promise.resolve();
  private pendingJobs = 0;
  private disposed = false;

  constructor(options: OcrServiceOptions = {}) {
    this.customPaths = options.paths;
    this.createWorkerFn = options.createWorkerFn ?? defaultCreateWorker;
    this.blobToImageDataFn =
      options.blobToImageDataFn ?? defaultBlobToImageData;
  }

  getPendingCount(): number {
    return this.pendingJobs;
  }

  private resolvePaths(): OcrWorkerAssetPaths {
    const defaults = getLocalOcrAssetPaths();
    return {
      wasmBasePath: this.customPaths?.wasmBasePath ?? defaults.wasmBasePath,
      detModelUrl: this.customPaths?.detModelUrl ?? defaults.detModelUrl,
      recModelUrl: this.customPaths?.recModelUrl ?? defaults.recModelUrl,
      dictUrl: this.customPaths?.dictUrl ?? defaults.dictUrl,
    };
  }

  private getWorker(): OcrWorkerLike {
    if (this.disposed) {
      throw new Error('OcrService has been disposed.');
    }

    if (!this.worker) {
      const worker = this.createWorkerFn();
      worker.onmessage = (event: MessageEvent<OcrWorkerResponse>) => {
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
      worker.onerror = (event: ErrorEvent) => {
        const err = new Error(event.message || 'OCR worker error');
        for (const entry of this.pending.values()) {
          entry.reject(err);
        }
        this.pending.clear();
        this.worker = null;
      };
      this.worker = worker;
    }

    return this.worker;
  }

  private sendRequest(
    request: OcrWorkerRequest,
    transfer?: Transferable[],
  ): Promise<OcrWorkerResponse> {
    const worker = this.getWorker();
    return new Promise<OcrWorkerResponse>((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      try {
        worker.postMessage(request, transfer);
      } catch (err) {
        this.pending.delete(request.id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  init(): Promise<void> {
    if (this.disposed) {
      return Promise.reject(new Error('OcrService has been disposed.'));
    }

    const run = async (): Promise<void> => {
      if (this.disposed) {
        throw new Error('OcrService has been disposed.');
      }
      const id = this.nextRequestId++;
      const res = await this.sendRequest({
        id,
        type: 'init',
        paths: this.resolvePaths(),
      });
      if (res.type !== 'ack') {
        throw new Error(`Unexpected OCR worker init response: ${res.type}`);
      }
    };

    const jobPromise = this.queueTail.then(run, run);
    this.queueTail = jobPromise.then(
      () => undefined,
      () => undefined,
    );
    return jobPromise;
  }

  recognizeText(image: Blob | ImageData): Promise<OcrRecognitionResult> {
    if (this.disposed) {
      return Promise.reject(new Error('OcrService has been disposed.'));
    }

    this.pendingJobs += 1;

    const run = async (): Promise<OcrRecognitionResult> => {
      if (this.disposed) {
        throw new Error('OcrService has been disposed.');
      }

      const imageData = isImageData(image)
        ? image
        : await this.blobToImageDataFn(image);

      const copy = new Uint8ClampedArray(imageData.data.length);
      copy.set(imageData.data);
      const rgbaBuffer = copy.buffer;

      const id = this.nextRequestId++;
      const res = await this.sendRequest(
        {
          id,
          type: 'recognize',
          rgbaBuffer,
          width: imageData.width,
          height: imageData.height,
          paths: this.resolvePaths(),
        },
        [rgbaBuffer],
      );

      if (res.type !== 'recognizeResult') {
        throw new Error(`Unexpected OCR worker response: ${res.type}`);
      }

      return {
        text: res.text ?? '',
        confidence:
          typeof res.confidence === 'number' && Number.isFinite(res.confidence)
            ? res.confidence
            : 0,
        lines: Array.isArray(res.lines) ? res.lines : [],
      };
    };

    const jobPromise = this.queueTail.then(run, run);

    this.queueTail = jobPromise.then(
      () => undefined,
      () => undefined,
    );

    return jobPromise.finally(() => {
      this.pendingJobs = Math.max(0, this.pendingJobs - 1);
    });
  }

  async terminate(): Promise<void> {
    const existing = this.worker;
    this.worker = null;
    for (const entry of this.pending.values()) {
      entry.reject(new Error('OcrService worker terminated.'));
    }
    this.pending.clear();
    if (existing) {
      try {
        existing.terminate();
      } catch {
        // Ignore worker termination errors
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.terminate();
  }
}

let defaultOcrService: OcrService | null = null;

export function getOcrService(): OcrService {
  if (!defaultOcrService) {
    defaultOcrService = new OcrService();
  }
  return defaultOcrService;
}

export function initOcrService(): Promise<void> {
  return getOcrService().init();
}

export function recognizeText(
  image: Blob | ImageData,
): Promise<OcrRecognitionResult> {
  return getOcrService().recognizeText(image);
}

export async function terminateOcrService(): Promise<void> {
  if (defaultOcrService) {
    const svc = defaultOcrService;
    defaultOcrService = null;
    await svc.dispose();
  }
}
