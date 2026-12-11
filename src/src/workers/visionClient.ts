import type {
  BestShotOptions,
  CaptureLimitingReason,
} from '../vision/bestShotController';
import type { Rect } from '../vision/metrics';
import type {
  ImageFilterMode,
  VisionWorkerRequest,
  VisionWorkerResponse,
} from './vision.worker';

export interface EvaluateFrameResult {
  sharpness: number;
  motion: number;
  isSteady: boolean;
  steadyElapsedMs: number;
  holdProgress: number;
  captureConfidence: number;
  frameScore: number;
  steadyScore: number;
  sharpScore: number;
  afScore: number;
  exposureScore: number;
  hasGlare: boolean;
  isLowLight: boolean;
  limitingReason: CaptureLimitingReason;
  triggered: boolean;
  waitingForNextSubject: boolean;
  bestImageData?: ImageData;
  bestTimestampMs?: number;
}

interface PendingRequest {
  resolve: (response: VisionWorkerResponse) => void;
  reject: (error: Error) => void;
}

function toImageData(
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

export class VisionClient {
  private worker: Worker;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private disposed = false;

  constructor(worker?: Worker) {
    this.worker =
      worker ??
      new Worker(new URL('./vision.worker.ts', import.meta.url), {
        type: 'module',
      });

    this.worker.onmessage = (event: MessageEvent<VisionWorkerResponse>) => {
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
      const err = new Error(event.message || 'Vision worker failed.');
      for (const [, entry] of this.pending) {
        entry.reject(err);
      }
      this.pending.clear();
    };
  }

  private send(
    request: VisionWorkerRequest,
    transfer: Transferable[] = [],
  ): Promise<VisionWorkerResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('VisionClient has been disposed.'));
    }

    return new Promise((resolve, reject) => {
      this.pending.set(request.id, { resolve, reject });
      this.worker.postMessage(request, transfer);
    });
  }

  async configureBestShot(options: BestShotOptions): Promise<void> {
    await this.send({ id: this.nextId++, type: 'configureBestShot', options });
  }

  async resetBestShot(options?: {
    cooldownMs?: number;
    requireSceneChange?: boolean;
  }): Promise<void> {
    await this.send({
      id: this.nextId++,
      type: 'resetBestShot',
      cooldownMs: options?.cooldownMs,
      requireSceneChange: options?.requireSceneChange,
    });
  }

  async evaluateFrame(
    imageData: ImageData,
    options: {
      timestampMs?: number;
      roi?: Rect;
      useController?: boolean;
      transferBuffer?: boolean;
    } = {},
  ): Promise<EvaluateFrameResult> {
    const bufferCopy = options.transferBuffer
      ? imageData.data.buffer
      : imageData.data.buffer.slice(
          imageData.data.byteOffset,
          imageData.data.byteOffset + imageData.data.byteLength,
        );

    const response = await this.send(
      {
        id: this.nextId++,
        type: 'evaluateFrame',
        rgbaBuffer: bufferCopy,
        width: imageData.width,
        height: imageData.height,
        timestampMs: options.timestampMs ?? Date.now(),
        roi: options.roi,
        useController: options.useController,
      },
      [bufferCopy],
    );

    if (response.type !== 'evaluateFrameResult') {
      throw new Error(`Unexpected response type: ${response.type}`);
    }

    return {
      sharpness: response.sharpness,
      motion: response.motion,
      isSteady: response.isSteady,
      steadyElapsedMs: response.steadyElapsedMs,
      holdProgress: response.holdProgress,
      captureConfidence: response.captureConfidence,
      frameScore: response.frameScore,
      steadyScore: response.steadyScore,
      sharpScore: response.sharpScore,
      afScore: response.afScore,
      exposureScore: response.exposureScore,
      hasGlare: response.hasGlare,
      isLowLight: response.isLowLight,
      limitingReason: response.limitingReason,
      triggered: response.triggered,
      waitingForNextSubject: response.waitingForNextSubject,
      bestImageData: response.bestFrame
        ? toImageData(
            response.bestFrame.rgbaBuffer,
            response.bestFrame.width,
            response.bestFrame.height,
          )
        : undefined,
      bestTimestampMs: response.bestFrame?.timestampMs,
    };
  }

  async applyFilter(
    imageData: ImageData,
    mode: ImageFilterMode,
    transferBuffer = false,
  ): Promise<ImageData> {
    const bufferCopy = transferBuffer
      ? imageData.data.buffer
      : imageData.data.buffer.slice(
          imageData.data.byteOffset,
          imageData.data.byteOffset + imageData.data.byteLength,
        );

    const response = await this.send(
      {
        id: this.nextId++,
        type: 'applyFilter',
        mode,
        rgbaBuffer: bufferCopy,
        width: imageData.width,
        height: imageData.height,
      },
      [bufferCopy],
    );

    if (response.type !== 'applyFilterResult') {
      throw new Error(`Unexpected response type: ${response.type}`);
    }

    return toImageData(response.rgbaBuffer, response.width, response.height);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [, entry] of this.pending) {
      entry.reject(new Error('VisionClient disposed.'));
    }
    this.pending.clear();
    this.worker.terminate();
  }
}
