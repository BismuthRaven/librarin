import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ZslFrameBuffer,
  bitmapToImageData,
  snapshotVideoBitmap,
} from '../zslBuffer';

describe('zslBuffer', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('snapshots sub-rect bitmap with createImageBitmap when cropRect is provided', async () => {
    const fakeBitmap = { width: 640, height: 800, close: vi.fn() } as unknown as ImageBitmap;
    const createBitmapMock = vi.fn().mockResolvedValue(fakeBitmap);
    vi.stubGlobal('createImageBitmap', createBitmapMock);

    const video = { videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;
    const result = await snapshotVideoBitmap(video, {
      x: 600,
      y: 100,
      width: 640,
      height: 800,
    });

    expect(result).toEqual({ bitmap: fakeBitmap, cropped: true });
    expect(createBitmapMock).toHaveBeenCalledTimes(1);
    expect(createBitmapMock).toHaveBeenCalledWith(video, 600, 100, 640, 800);
  });

  it('falls back to full-frame createImageBitmap when sub-rect arguments throw', async () => {
    const fullBitmap = { width: 1920, height: 1080, close: vi.fn() } as unknown as ImageBitmap;
    const createBitmapMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('sub-rect unsupported'))
      .mockResolvedValueOnce(fullBitmap);
    vi.stubGlobal('createImageBitmap', createBitmapMock);

    const video = { videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;
    const result = await snapshotVideoBitmap(video, {
      x: 600,
      y: 100,
      width: 640,
      height: 800,
    });

    expect(result).toEqual({ bitmap: fullBitmap, cropped: false });
    expect(createBitmapMock).toHaveBeenCalledTimes(2);
    expect(createBitmapMock).toHaveBeenNthCalledWith(1, video, 600, 100, 640, 800);
    expect(createBitmapMock).toHaveBeenNthCalledWith(2, video);
  });

  it('tracks cropped flag in ZslFrameBuffer entries and supports cropRect in bitmapToImageData', () => {
    const buffer = new ZslFrameBuffer(2);
    const croppedBitmap = { width: 640, height: 800, close: vi.fn() } as unknown as ImageBitmap;
    buffer.push(1000, croppedBitmap, 0.9, true);
    expect(buffer.findBest(1000)?.cropped).toBe(true);

    const drawImage = vi.fn();
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
      width: w,
      height: h,
      data: new Uint8ClampedArray(w * h * 4),
      colorSpace: 'srgb',
    }));
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage, getImageData }),
    } as unknown as HTMLCanvasElement;

    const fullBitmap = { width: 1920, height: 1080, close: vi.fn() } as unknown as ImageBitmap;
    const img = bitmapToImageData(fullBitmap, canvas, 400, {
      x: 560,
      y: 40,
      width: 800,
      height: 1000,
    });

    expect(img?.width).toBe(320);
    expect(img?.height).toBe(400);
    expect(drawImage).toHaveBeenCalledWith(
      fullBitmap,
      560,
      40,
      800,
      1000,
      0,
      0,
      320,
      400,
    );
  });
});
