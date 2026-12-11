import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CameraAccessError,
  captureBestStillFrame,
  captureVideoFrame,
  getTorchSupport,
  isImageCaptureSupported,
  listVideoDevices,
  setTorch,
  startCameraStream,
  stopCameraStream,
} from '../cameraService';

function createMockTrack(options?: {
  torch?: boolean;
  focusMode?: string[];
  applyConstraintsShouldFail?: boolean;
}) {
  return {
    stop: vi.fn(),
    getCapabilities: vi.fn(() => {
      const caps: Record<string, unknown> = {};
      if (options?.torch !== undefined) caps.torch = options.torch;
      if (options?.focusMode !== undefined) caps.focusMode = options.focusMode;
      return caps;
    }),
    applyConstraints: options?.applyConstraintsShouldFail
      ? vi.fn().mockRejectedValue(new Error('constraint failed'))
      : vi.fn().mockResolvedValue(undefined),
  } as unknown as MediaStreamTrack;
}

function createMockStream(tracks: MediaStreamTrack[]): MediaStream {
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks,
  } as unknown as MediaStream;
}

describe('cameraService', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { isSecureContext: true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists only videoinput devices', async () => {
    const enumerateDevices = vi.fn().mockResolvedValue([
      { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic' },
      { kind: 'videoinput', deviceId: 'cam-1', label: 'Built-in Camera' },
      { kind: 'videoinput', deviceId: 'cam-2', label: 'USB Webcam' },
    ]);
    vi.stubGlobal('navigator', {
      mediaDevices: { enumerateDevices },
    });

    const devices = await listVideoDevices();
    expect(devices).toHaveLength(2);
    expect(devices.map((d) => d.deviceId)).toEqual(['cam-1', 'cam-2']);
  });

  it('requests rear camera with 1920x1080 by default and falls back if rejected', async () => {
    const stream = createMockStream([createMockTrack()]);
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('bad res', 'OverconstrainedError'))
      .mockResolvedValueOnce(stream);

    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia },
    });

    const result = await startCameraStream();
    expect(result).toBe(stream);
    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      video: {
        facingMode: { ideal: 'environment' },
      },
      audio: false,
    });
  });

  it('throws insecure-context error when window.isSecureContext is false', async () => {
    vi.stubGlobal('window', { isSecureContext: false });
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: vi.fn() },
    });

    await expect(startCameraStream()).rejects.toMatchObject({
      name: 'CameraAccessError',
      code: 'insecure-context',
    } satisfies Partial<CameraAccessError>);
  });

  it('detects torch support and toggles torch safely', async () => {
    const torchTrack = createMockTrack({ torch: true });
    const torchStream = createMockStream([torchTrack]);
    expect(getTorchSupport(torchStream)).toBe(true);
    expect(await setTorch(torchStream, true)).toBe(true);
    expect(torchTrack.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ torch: true }],
    });

    const desktopTrack = createMockTrack({ torch: false });
    const desktopStream = createMockStream([desktopTrack]);
    expect(getTorchSupport(desktopStream)).toBe(false);
    expect(await setTorch(desktopStream, true)).toBe(false);
  });

  it('stops all tracks on stopCameraStream', () => {
    const t1 = createMockTrack();
    const t2 = createMockTrack();
    const stream = createMockStream([t1, t2]);

    stopCameraStream(stream);
    expect(t1.stop).toHaveBeenCalledTimes(1);
    expect(t2.stop).toHaveBeenCalledTimes(1);
  });

  it('requests continuous autofocus when supported by the video track', async () => {
    const afTrack = createMockTrack({ focusMode: ['manual', 'continuous'] });
    const stream = createMockStream([afTrack]);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });

    await startCameraStream();
    expect(afTrack.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: 'continuous' }],
    });
  });

  it('does not fail stream startup if continuous autofocus constraint is rejected', async () => {
    const flakyTrack = createMockTrack({
      focusMode: ['continuous'],
      applyConstraintsShouldFail: true,
    });
    const stream = createMockStream([flakyTrack]);
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) },
    });

    const result = await startCameraStream();
    expect(result).toBe(stream);
    expect(flakyTrack.applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: 'continuous' }],
    });
  });

  describe('captureBestStillFrame & isImageCaptureSupported', () => {
    function makeMockVideo(width = 1920, height = 1080): HTMLVideoElement {
      return {
        videoWidth: width,
        videoHeight: height,
      } as unknown as HTMLVideoElement;
    }

    function stubCanvasDrawing() {
      const drawImageCalls: unknown[][] = [];
      const makeCtx = () => {
        let w = 0;
        let h = 0;
        return {
          drawImage: vi.fn((...args: unknown[]) => {
            drawImageCalls.push(args);
            if (args.length >= 9) {
              w = Number(args[7]);
              h = Number(args[8]);
            } else {
              w = Number(args[3]);
              h = Number(args[4]);
            }
          }),
          getImageData: vi.fn((_x: number, _y: number, gw: number, gh: number) => ({
            width: gw || w,
            height: gh || h,
            data: new Uint8ClampedArray((gw || w) * (gh || h) * 4),
            colorSpace: 'srgb',
          })),
        };
      };

      class MockOffscreenCanvas {
        width: number;
        height: number;
        private ctx = makeCtx();
        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
        }
        getContext() {
          return this.ctx;
        }
      }

      vi.stubGlobal('OffscreenCanvas', MockOffscreenCanvas);
      vi.stubGlobal('document', {
        createElement: vi.fn(() => {
          const ctx = makeCtx();
          return {
            width: 0,
            height: 0,
            getContext: () => ctx,
          };
        }),
      });

      return { drawImageCalls };
    }

    it('uses ImageCapture.takePhoto() when supported and downscales to maxDimension', async () => {
      stubCanvasDrawing();
      const closeMock = vi.fn();
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn().mockResolvedValue({
          width: 4000,
          height: 3000,
          close: closeMock,
        }),
      );

      const takePhoto = vi
        .fn()
        .mockResolvedValue(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }));
      class MockImageCapture {
        takePhoto = takePhoto;
      }
      vi.stubGlobal('ImageCapture', MockImageCapture);

      const track = createMockTrack();
      const stream = createMockStream([track]);
      expect(isImageCaptureSupported(stream)).toBe(true);

      const result = await captureBestStillFrame(makeMockVideo(), stream, 2400);
      expect(result.source).toBe('takePhoto');
      expect(takePhoto).toHaveBeenCalledTimes(1);
      expect(result.imageData.width).toBe(2400);
      expect(result.imageData.height).toBe(1800);
      expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it('falls back to captureVideoFrame when ImageCapture is unavailable', async () => {
      stubCanvasDrawing();
      vi.stubGlobal('ImageCapture', undefined);

      const stream = createMockStream([createMockTrack()]);
      expect(isImageCaptureSupported(stream)).toBe(false);

      const result = await captureBestStillFrame(
        makeMockVideo(1920, 1080),
        stream,
        2400,
      );
      expect(result.source).toBe('video');
      expect(result.imageData.width).toBe(1920);
      expect(result.imageData.height).toBe(1080);
    });

    it('falls back to captureVideoFrame when takePhoto() rejects', async () => {
      stubCanvasDrawing();
      class FailingImageCapture {
        takePhoto = vi.fn().mockRejectedValue(new Error('hardware busy'));
      }
      vi.stubGlobal('ImageCapture', FailingImageCapture);

      const stream = createMockStream([createMockTrack()]);
      const result = await captureBestStillFrame(
        makeMockVideo(1280, 720),
        stream,
        2400,
      );
      expect(result.source).toBe('video');
      expect(result.imageData.width).toBe(1280);
      expect(result.imageData.height).toBe(720);
    });

    it('crops captureVideoFrame with 9-arg drawImage and scales maxDimension against cropped size', () => {
      const { drawImageCalls } = stubCanvasDrawing();
      const video = makeMockVideo(1920, 1080);

      // Crop 800x1000 out of 1920x1080, with maxDimension = 500 -> scaled to 400x500
      const { imageData } = captureVideoFrame(video, 500, {
        x: 560,
        y: 40,
        width: 800,
        height: 1000,
      });

      expect(imageData.width).toBe(400);
      expect(imageData.height).toBe(500);
      expect(drawImageCalls).toHaveLength(1);
      expect(drawImageCalls[0]).toEqual([video, 560, 40, 800, 1000, 0, 0, 400, 500]);
    });

    it('crops takePhoto() still via mapNormalizedRoiToStill when normalizedCrop is provided', async () => {
      const { drawImageCalls } = stubCanvasDrawing();
      const bitmap = {
        width: 4000,
        height: 3000,
        close: vi.fn(),
      };
      vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));

      class MockImageCapture {
        takePhoto = vi
          .fn()
          .mockResolvedValue(new Blob(['jpeg-bytes'], { type: 'image/jpeg' }));
      }
      vi.stubGlobal('ImageCapture', MockImageCapture);

      const stream = createMockStream([createMockTrack()]);
      // 16:9 preview (1920x1080) -> 4:3 still (4000x3000): fovW=4000, fovH=2250, fovY=375
      // normalizedCrop { x: 0.25, y: 0.1, width: 0.5, height: 0.8 } -> (1000, 600, 2000, 1800)
      const result = await captureBestStillFrame(
        makeMockVideo(1920, 1080),
        stream,
        2400,
        1500,
        { normalizedCrop: { x: 0.25, y: 0.1, width: 0.5, height: 0.8 } },
      );

      expect(result.source).toBe('takePhoto');
      expect(result.imageData.width).toBe(2000);
      expect(result.imageData.height).toBe(1800);
      expect(drawImageCalls).toHaveLength(1);
      expect(drawImageCalls[0]).toEqual([
        bitmap,
        1000,
        600,
        2000,
        1800,
        0,
        0,
        2000,
        1800,
      ]);
      expect(bitmap.close).toHaveBeenCalledTimes(1);
    });

    it('applies matching crop when captureBestStillFrame falls back to video capture', async () => {
      const { drawImageCalls } = stubCanvasDrawing();
      vi.stubGlobal('ImageCapture', undefined);

      const video = makeMockVideo(1920, 1080);
      const stream = createMockStream([createMockTrack()]);
      const result = await captureBestStillFrame(video, stream, 2400, 1500, {
        normalizedCrop: { x: 0.25, y: 0.1, width: 0.5, height: 0.8 },
      });

      expect(result.source).toBe('video');
      expect(result.imageData.width).toBe(960);
      expect(result.imageData.height).toBe(864);
      expect(drawImageCalls).toHaveLength(1);
      expect(drawImageCalls[0]).toEqual([
        video,
        480,
        108,
        960,
        864,
        0,
        0,
        960,
        864,
      ]);
    });
  });
});
