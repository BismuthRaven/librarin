import {
  prepareZXingModule,
  readBarcodes,
  type Position,
} from 'zxing-wasm/reader';
import { fromZXingFormat, toZXingFormats } from '../barcode/barcodeFormats';
import type { BarcodeFormat } from '../types/book';

export interface BarcodePosition {
  topLeft: { x: number; y: number };
  topRight: { x: number; y: number };
  bottomLeft: { x: number; y: number };
  bottomRight: { x: number; y: number };
}

export interface DetectedBarcode {
  text: string;
  format: BarcodeFormat;
  position: BarcodePosition;
}

export type BarcodeWorkerRequest =
  | {
      id: number;
      type: 'init';
      wasmUrl: string;
    }
  | {
      id: number;
      type: 'decode';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      formats?: BarcodeFormat[];
    };

export type BarcodeWorkerResponse =
  | {
      id: number;
      type: 'ack';
    }
  | {
      id: number;
      type: 'decodeResult';
      results: DetectedBarcode[];
    }
  | {
      id: number;
      type: 'error';
      message: string;
    };

interface WorkerScope {
  postMessage(message: BarcodeWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<BarcodeWorkerRequest>) => void) | null;
}

const workerSelf = self as unknown as WorkerScope;

let configuredWasmUrl: string | null = null;
let initPromise: Promise<void> | null = null;

function makeImageDataFromBuffer(
  rgbaBuffer: ArrayBuffer,
  width: number,
  height: number,
): ImageData {
  const data = new Uint8ClampedArray(rgbaBuffer);
  if (typeof ImageData !== 'undefined') {
    return new ImageData(data, width, height);
  }
  return {
    data,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

function normalizePosition(pos: Position): BarcodePosition {
  return {
    topLeft: { x: pos.topLeft.x, y: pos.topLeft.y },
    topRight: { x: pos.topRight.x, y: pos.topRight.y },
    bottomLeft: { x: pos.bottomLeft.x, y: pos.bottomLeft.y },
    bottomRight: { x: pos.bottomRight.x, y: pos.bottomRight.y },
  };
}

async function ensureInitialized(wasmUrl: string): Promise<void> {
  if (configuredWasmUrl === wasmUrl && initPromise) {
    return initPromise;
  }

  configuredWasmUrl = wasmUrl;
  initPromise = prepareZXingModule({
    overrides: {
      locateFile: () => wasmUrl,
    },
    fireImmediately: true,
  }).then(() => undefined);

  return initPromise;
}

workerSelf.onmessage = async (event: MessageEvent<BarcodeWorkerRequest>) => {
  const msg = event.data;

  try {
    switch (msg.type) {
      case 'init': {
        await ensureInitialized(msg.wasmUrl);
        workerSelf.postMessage({ id: msg.id, type: 'ack' });
        break;
      }

      case 'decode': {
        if (!configuredWasmUrl || !initPromise) {
          throw new Error(
            'Barcode worker is not initialized with a local WASM URL.',
          );
        }
        await initPromise;

        const imageData = makeImageDataFromBuffer(
          msg.rgbaBuffer,
          msg.width,
          msg.height,
        );

        const rawResults = await readBarcodes(imageData, {
          formats: toZXingFormats(msg.formats),
          tryHarder: true,
          tryRotate: true,
          eanAddOnSymbol: 'Ignore',
          maxNumberOfSymbols: 4,
        });

        const results: DetectedBarcode[] = [];
        for (const item of rawResults) {
          if (!item.isValid) continue;
          const format = fromZXingFormat(item.format);
          if (!format) continue;
          results.push({
            text: item.text,
            format,
            position: normalizePosition(item.position),
          });
        }

        workerSelf.postMessage({
          id: msg.id,
          type: 'decodeResult',
          results,
        });
        break;
      }
    }
  } catch (err) {
    workerSelf.postMessage({
      id: msg.id,
      type: 'error',
      message: err instanceof Error ? err.message : 'Barcode worker error',
    });
  }
};
