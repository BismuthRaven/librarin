import {
  BestShotController,
  type BestShotOptions,
  type CaptureLimitingReason,
} from '../vision/bestShotController';
import {
  applyScannyFilter,
  enhanceColorCover,
  prepareOcrImage,
} from '../vision/filters';
import {
  computeExposureSanity,
  computeFrameDiff,
  computeTiledLaplacianVariance,
  toGrayscale,
  type Rect,
} from '../vision/metrics';

export type ImageFilterMode = 'color-cover' | 'scanny' | 'ocr-soft';

export interface BufferedFramePayload {
  rgbaBuffer: ArrayBuffer;
  width: number;
  height: number;
  timestampMs: number;
}

export type VisionWorkerRequest =
  | {
      id: number;
      type: 'configureBestShot';
      options: BestShotOptions;
    }
  | {
      id: number;
      type: 'resetBestShot';
      cooldownMs?: number;
      requireSceneChange?: boolean;
    }
  | {
      id: number;
      type: 'evaluateFrame';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      timestampMs: number;
      roi?: Rect;
      useController?: boolean;
    }
  | {
      id: number;
      type: 'applyFilter';
      mode: ImageFilterMode;
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
    };

export type VisionWorkerResponse =
  | {
      id: number;
      type: 'ack';
    }
  | {
      id: number;
      type: 'evaluateFrameResult';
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
      bestFrame?: BufferedFramePayload;
    }
  | {
      id: number;
      type: 'applyFilterResult';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      id: number;
      type: 'error';
      message: string;
    };

interface WorkerScope {
  postMessage(message: VisionWorkerResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<VisionWorkerRequest>) => void) | null;
}

const workerSelf = self as unknown as WorkerScope;

const controller = new BestShotController<BufferedFramePayload>();
let prevStatelessGray: Uint8Array | null = null;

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

workerSelf.onmessage = (event: MessageEvent<VisionWorkerRequest>) => {
  const msg = event.data;

  try {
    switch (msg.type) {
      case 'configureBestShot': {
        controller.updateOptions(msg.options);
        workerSelf.postMessage({ id: msg.id, type: 'ack' });
        break;
      }

      case 'resetBestShot': {
        controller.reset({
          cooldownMs: msg.cooldownMs,
          requireSceneChange: msg.requireSceneChange,
        });
        prevStatelessGray = null;
        workerSelf.postMessage({ id: msg.id, type: 'ack' });
        break;
      }

      case 'evaluateFrame': {
        const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
        const gray = toGrayscale(rgba, msg.width, msg.height);

        if (msg.useController !== false) {
          const result = controller.pushFrame({
            frame: {
              rgbaBuffer: msg.rgbaBuffer,
              width: msg.width,
              height: msg.height,
              timestampMs: msg.timestampMs,
            },
            gray,
            rgba,
            width: msg.width,
            height: msg.height,
            timestampMs: msg.timestampMs,
            roi: msg.roi,
          });

          const response: VisionWorkerResponse = {
            id: msg.id,
            type: 'evaluateFrameResult',
            sharpness: result.sharpness,
            motion: result.motion,
            isSteady: result.isSteady,
            steadyElapsedMs: result.steadyElapsedMs,
            holdProgress: result.holdProgress,
            captureConfidence: result.captureConfidence,
            frameScore: result.frameScore,
            steadyScore: result.steadyScore,
            sharpScore: result.sharpScore,
            afScore: result.afScore,
            exposureScore: result.exposureScore,
            hasGlare: result.hasGlare,
            isLowLight: result.isLowLight,
            limitingReason: result.limitingReason,
            triggered: result.triggered,
            waitingForNextSubject: result.waitingForNextSubject,
            bestFrame: result.bestFrame?.frame,
          };

          const transfer: Transferable[] = [];
          if (result.bestFrame?.frame.rgbaBuffer) {
            transfer.push(result.bestFrame.frame.rgbaBuffer);
          }

          workerSelf.postMessage(response, transfer);
        } else {
          const sharpness = computeTiledLaplacianVariance(
            gray,
            msg.width,
            msg.height,
            msg.roi,
          );
          const motion =
            prevStatelessGray && prevStatelessGray.length === gray.length
              ? computeFrameDiff(prevStatelessGray, gray, msg.roi, msg.width)
              : 0;
          const exposure = computeExposureSanity(
            rgba,
            msg.width,
            msg.height,
            msg.roi,
          );
          prevStatelessGray = gray;

          workerSelf.postMessage({
            id: msg.id,
            type: 'evaluateFrameResult',
            sharpness,
            motion,
            isSteady: motion < 14,
            steadyElapsedMs: 0,
            holdProgress: 0,
            captureConfidence: 0,
            frameScore: 0,
            steadyScore: motion < 14 ? 1 : 0,
            sharpScore: 0,
            afScore: 1,
            exposureScore: exposure.multiplier,
            hasGlare: exposure.hasGlare,
            isLowLight: exposure.isLowLight,
            limitingReason: exposure.hasGlare
              ? 'glare'
              : motion < 14
                ? 'locking'
                : 'moving',
            triggered: false,
            waitingForNextSubject: false,
          });
        }
        break;
      }

      case 'applyFilter': {
        const inputImageData = makeImageDataFromBuffer(
          msg.rgbaBuffer,
          msg.width,
          msg.height,
        );
        const output =
          msg.mode === 'ocr-soft'
            ? prepareOcrImage(inputImageData)
            : msg.mode === 'scanny'
              ? applyScannyFilter(inputImageData)
              : enhanceColorCover(inputImageData);

        const outBuffer = output.data.buffer.slice(
          output.data.byteOffset,
          output.data.byteOffset + output.data.byteLength,
        );

        workerSelf.postMessage(
          {
            id: msg.id,
            type: 'applyFilterResult',
            rgbaBuffer: outBuffer,
            width: output.width,
            height: output.height,
          },
          [outBuffer],
        );
        break;
      }
    }
  } catch (err) {
    workerSelf.postMessage({
      id: msg.id,
      type: 'error',
      message: err instanceof Error ? err.message : 'Vision worker error',
    });
  }
};
