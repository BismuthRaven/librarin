import * as ort from 'onnxruntime-web';
import {
  decodeCtcGreedy,
  extractDbNetBoxes,
  parseOcrDictionary,
  type TextBox,
} from '../ocr/ocrPostProcess';

export interface OcrLineResult {
  text: string;
  confidence: number;
  box: [number, number, number, number];
}

export interface OcrWorkerAssetPaths {
  wasmBasePath: string;
  detModelUrl: string;
  recModelUrl: string;
  dictUrl: string;
}

export type OcrWorkerRequest =
  | {
      id: number;
      type: 'init';
      paths: OcrWorkerAssetPaths;
    }
  | {
      id: number;
      type: 'recognize';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      paths: OcrWorkerAssetPaths;
    };

export type OcrWorkerResponse =
  | {
      id: number;
      type: 'ack';
    }
  | {
      id: number;
      type: 'recognizeResult';
      text: string;
      confidence: number;
      lines: OcrLineResult[];
    }
  | {
      id: number;
      type: 'error';
      message: string;
    };

interface WorkerScope {
  postMessage(message: OcrWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<OcrWorkerRequest>) => void) | null;
}

const workerSelf = self as unknown as WorkerScope;

const DET_MAX_SIDE = 960;
const REC_TARGET_HEIGHT = 48;
const REC_MAX_WIDTH = 1280;

// ImageNet mean/std used by PaddleOCR DBNet++ detection models
const DET_MEAN = [0.485, 0.456, 0.406] as const;
const DET_STD = [0.229, 0.224, 0.225] as const;

let detSession: ort.InferenceSession | null = null;
let recSession: ort.InferenceSession | null = null;
let dictionary: string[] | null = null;
let initPromise: Promise<void> | null = null;

async function createSessionWithFallback(
  modelUrl: string,
): Promise<ort.InferenceSession> {
  const response = await fetch(modelUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch OCR model ${modelUrl}: HTTP ${response.status}`);
  }
  const modelBytes = new Uint8Array(await response.arrayBuffer());

  const hasWebGpu =
    typeof navigator !== 'undefined' && 'gpu' in navigator;

  if (hasWebGpu) {
    try {
      return await ort.InferenceSession.create(modelBytes, {
        executionProviders: ['webgpu', 'wasm'],
      });
    } catch {
      // Fall back to pure WASM execution provider
    }
  }

  return ort.InferenceSession.create(modelBytes, {
    executionProviders: ['wasm'],
  });
}

async function ensureInitialized(paths: OcrWorkerAssetPaths): Promise<void> {
  if (detSession && recSession && dictionary) return;

  if (!initPromise) {
    initPromise = (async () => {
      ort.env.wasm.wasmPaths = paths.wasmBasePath;
      // Single-threaded WASM avoids COOP/COEP SharedArrayBuffer requirements on static hosts
      ort.env.wasm.numThreads = 1;

      const [det, rec, dictRes] = await Promise.all([
        createSessionWithFallback(paths.detModelUrl),
        createSessionWithFallback(paths.recModelUrl),
        fetch(paths.dictUrl),
      ]);

      if (!dictRes.ok) {
        throw new Error(`Failed to fetch OCR dictionary ${paths.dictUrl}: HTTP ${dictRes.status}`);
      }
      const dictText = await dictRes.text();

      detSession = det;
      recSession = rec;
      dictionary = parseOcrDictionary(dictText);
    })().catch((err: unknown) => {
      initPromise = null;
      throw err instanceof Error ? err : new Error(String(err));
    });
  }

  return initPromise;
}

/**
 * Resizes RGBA image to multiple of 32 (capped at DET_MAX_SIDE) and normalizes
 * into CHW Float32 tensor for DBNet++.
 */
function preprocessForDetection(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
): {
  tensor: ort.Tensor;
  resizedW: number;
  resizedH: number;
  scaleX: number;
  scaleY: number;
} {
  const longSide = Math.max(srcW, srcH);
  const ratio = longSide > DET_MAX_SIDE ? DET_MAX_SIDE / longSide : 1;
  const resizedW = Math.max(32, Math.round((srcW * ratio) / 32) * 32);
  const resizedH = Math.max(32, Math.round((srcH * ratio) / 32) * 32);

  const planeSize = resizedW * resizedH;
  const floatData = new Float32Array(3 * planeSize);

  const sxRatio = srcW / resizedW;
  const syRatio = srcH / resizedH;

  for (let y = 0; y < resizedH; y++) {
    const sy = Math.min(srcH - 1, Math.floor(y * syRatio));
    const srcRow = sy * srcW;
    const dstRow = y * resizedW;

    for (let x = 0; x < resizedW; x++) {
      const sx = Math.min(srcW - 1, Math.floor(x * sxRatio));
      const p = (srcRow + sx) * 4;
      const dst = dstRow + x;

      // PaddleOCR DBNet expects BGR order normalized with ImageNet mean/std
      const r = rgba[p]! / 255;
      const g = rgba[p + 1]! / 255;
      const b = rgba[p + 2]! / 255;

      floatData[dst] = (b - DET_MEAN[0]) / DET_STD[0];
      floatData[planeSize + dst] = (g - DET_MEAN[1]) / DET_STD[1];
      floatData[2 * planeSize + dst] = (r - DET_MEAN[2]) / DET_STD[2];
    }
  }

  return {
    tensor: new ort.Tensor('float32', floatData, [1, 3, resizedH, resizedW]),
    resizedW,
    resizedH,
    scaleX: srcW / resizedW,
    scaleY: srcH / resizedH,
  };
}

/**
 * Crops a text box from the source RGBA image, rotates 90° CCW if strongly vertical,
 * resizes to REC_TARGET_HEIGHT with bilinear sampling, and normalizes to [-1, 1] CHW.
 */
function preprocessCropForRecognition(
  rgba: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  box: TextBox,
): ort.Tensor {
  const rotateVertical = box.height > box.width * 1.6;
  const cropW = rotateVertical ? box.height : box.width;
  const cropH = rotateVertical ? box.width : box.height;

  const targetH = REC_TARGET_HEIGHT;
  const targetW = Math.max(
    16,
    Math.min(REC_MAX_WIDTH, Math.round((cropW / Math.max(1, cropH)) * targetH)),
  );

  const planeSize = targetW * targetH;
  const floatData = new Float32Array(3 * planeSize);

  const xScale = cropW / targetW;
  const yScale = cropH / targetH;

  for (let ty = 0; ty < targetH; ty++) {
    const cy = Math.min(cropH - 1, Math.floor(ty * yScale));
    const dstRow = ty * targetW;

    for (let tx = 0; tx < targetW; tx++) {
      const cx = Math.min(cropW - 1, Math.floor(tx * xScale));

      const sx = rotateVertical
        ? Math.min(srcW - 1, Math.max(0, box.x + cy))
        : Math.min(srcW - 1, Math.max(0, box.x + cx));
      const sy = rotateVertical
        ? Math.min(srcH - 1, Math.max(0, box.y + (box.height - 1 - cx)))
        : Math.min(srcH - 1, Math.max(0, box.y + cy));

      const p = (sy * srcW + sx) * 4;
      const dst = dstRow + tx;

      // PP-OCR recognition expects BGR normalized to [-1, 1]
      floatData[dst] = (rgba[p + 2]! / 255 - 0.5) / 0.5;
      floatData[planeSize + dst] = (rgba[p + 1]! / 255 - 0.5) / 0.5;
      floatData[2 * planeSize + dst] = (rgba[p]! / 255 - 0.5) / 0.5;
    }
  }

  return new ort.Tensor('float32', floatData, [1, 3, targetH, targetW]);
}

async function runOcr(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  paths: OcrWorkerAssetPaths,
): Promise<{ text: string; confidence: number; lines: OcrLineResult[] }> {
  await ensureInitialized(paths);
  if (!detSession || !recSession || !dictionary) {
    throw new Error('OCR sessions failed to initialize.');
  }

  const { tensor: detTensor, resizedW, resizedH, scaleX, scaleY } =
    preprocessForDetection(rgba, width, height);

  const detInputName = detSession.inputNames[0]!;
  const detOutputName = detSession.outputNames[0]!;
  const detOutputs = await detSession.run({ [detInputName]: detTensor });
  const detOut = detOutputs[detOutputName]!;
  const probMap = detOut.data as Float32Array;

  const boxes = extractDbNetBoxes(probMap, resizedW, resizedH, {
    scaleX,
    scaleY,
    maxWidth: width,
    maxHeight: height,
  });

  if (boxes.length === 0) {
    return { text: '', confidence: 0, lines: [] };
  }

  const recInputName = recSession.inputNames[0]!;
  const recOutputName = recSession.outputNames[0]!;
  const lines: OcrLineResult[] = [];

  for (const box of boxes) {
    const cropTensor = preprocessCropForRecognition(rgba, width, height, box);
    const recOutputs = await recSession.run({ [recInputName]: cropTensor });
    const recOut = recOutputs[recOutputName]!;
    const dims = recOut.dims;
    const seqLen = Number(dims[1] ?? 0);
    const numClasses = Number(dims[2] ?? 0);
    const decoded = decodeCtcGreedy(
      recOut.data as Float32Array,
      seqLen,
      numClasses,
      dictionary,
    );

    if (decoded.text) {
      lines.push({
        text: decoded.text,
        confidence: decoded.confidence,
        box: [box.x, box.y, box.width, box.height],
      });
    }
  }

  if (lines.length === 0) {
    return { text: '', confidence: 0, lines: [] };
  }

  const meanConf =
    lines.reduce((acc, line) => acc + line.confidence, 0) / lines.length;

  return {
    text: lines.map((l) => l.text).join('\n'),
    confidence: Math.round(meanConf * 10) / 10,
    lines,
  };
}

workerSelf.onmessage = (event: MessageEvent<OcrWorkerRequest>) => {
  const msg = event.data;

  void (async () => {
    try {
      if (msg.type === 'init') {
        await ensureInitialized(msg.paths);
        workerSelf.postMessage({ id: msg.id, type: 'ack' });
        return;
      }

      if (msg.type === 'recognize') {
        const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
        const result = await runOcr(rgba, msg.width, msg.height, msg.paths);
        workerSelf.postMessage({
          id: msg.id,
          type: 'recognizeResult',
          text: result.text,
          confidence: result.confidence,
          lines: result.lines,
        });
      }
    } catch (err) {
      workerSelf.postMessage({
        id: msg.id,
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  })();
};
