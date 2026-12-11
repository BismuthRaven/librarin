import { describe, expect, it } from 'vitest';
import {
  STEP_ROI_PADDING,
  computeCoverTransform,
  computeGuideCropRect,
  mapNormalizedRoiToStill,
} from '../roiGeometry';

describe('roiGeometry', () => {
  describe('computeCoverTransform', () => {
    it('computes horizontal clipping for portrait 3:4 viewport with 1920x1080 landscape video', () => {
      const { scale, offsetX, offsetY } = computeCoverTransform(
        1920,
        1080,
        300,
        400,
      );

      expect(scale).toBeCloseTo(400 / 1080, 6);
      expect(offsetY).toBeCloseTo(0, 6);
      // 1920 * (400 / 1080) = 711.111..., excess = 411.111..., offsetX = 205.555...
      expect(offsetX).toBeCloseTo((1920 * (400 / 1080) - 300) / 2, 6);
    });

    it('computes vertical clipping for landscape 16:10 viewport with 1080x1920 portrait video', () => {
      const { scale, offsetX, offsetY } = computeCoverTransform(
        1080,
        1920,
        640,
        400,
      );

      expect(scale).toBeCloseTo(640 / 1080, 6);
      expect(offsetX).toBeCloseTo(0, 6);
      expect(offsetY).toBeCloseTo((1920 * (640 / 1080) - 400) / 2, 6);
    });
  });

  describe('computeGuideCropRect', () => {
    it('maps a centered guide box under object-fit: cover and applies per-side invisible padding', () => {
      // Portrait 3:4 viewport (300x400) showing 1920x1080 video (visible region is x=[555..1365], y=[0..1080])
      const videoRect = { left: 20, top: 40, width: 300, height: 400 };
      // Centered guide covering 80% width x 75% height of viewport -> 240x300
      // In video pixels (scale = 400/1080 = 1/2.7):
      // sw = 240 * 2.7 = 648, sh = 300 * 2.7 = 810
      // sx = 555 + 30 * 2.7 = 636, sy = 50 * 2.7 = 135
      const guideRect = { left: 50, top: 90, width: 240, height: 300 };

      const noPad = computeGuideCropRect(
        videoRect,
        guideRect,
        1920,
        1080,
        { x: 0, y: 0 },
      );
      expect(noPad.sourceRect).toEqual({
        x: 636,
        y: 135,
        width: 648,
        height: 810,
      });
      expect(noPad.normalizedRect.x).toBeCloseTo(636 / 1920, 6);
      expect(noPad.normalizedRect.y).toBeCloseTo(135 / 1080, 6);
      expect(noPad.normalizedRect.width).toBeCloseTo(648 / 1920, 6);
      expect(noPad.normalizedRect.height).toBeCloseTo(810 / 1080, 6);

      // With cover padding (5% per side):
      // padX = 0.05 * 648 = 32.4 -> floor(636 - 32.4)=603, ceil(636+648+32.4)=1317 -> width=714
      // padY = 0.05 * 810 = 40.5 -> floor(135 - 40.5)=94, ceil(135+810+40.5)=986 -> height=892
      const padded = computeGuideCropRect(
        videoRect,
        guideRect,
        1920,
        1080,
        STEP_ROI_PADDING.cover,
      );
      expect(padded.sourceRect).toEqual({
        x: 603,
        y: 94,
        width: 714,
        height: 892,
      });
      expect(padded.normalizedRect).toEqual({
        x: 603 / 1920,
        y: 94 / 1080,
        width: 714 / 1920,
        height: 892 / 1080,
      });
    });

    it('clamps padded guide rects cleanly to [0, videoW] x [0, videoH]', () => {
      const videoRect = { left: 0, top: 0, width: 640, height: 360 };
      // Guide fills the entire viewport; adding padding should clamp cleanly to [0, 1280] x [0, 720]
      const guideRect = { left: 0, top: 0, width: 640, height: 360 };

      const result = computeGuideCropRect(
        videoRect,
        guideRect,
        1280,
        720,
        STEP_ROI_PADDING.barcode,
      );
      expect(result.sourceRect).toEqual({
        x: 0,
        y: 0,
        width: 1280,
        height: 720,
      });
      expect(result.normalizedRect).toEqual({
        x: 0,
        y: 0,
        width: 1,
        height: 1,
      });
    });

    it('falls back safely on degenerate/zero DOM rects without throwing', () => {
      const zeroRect = { left: 0, top: 0, width: 0, height: 0 };

      const bookFallback = computeGuideCropRect(
        zeroRect,
        null,
        1920,
        1080,
        STEP_ROI_PADDING.cover,
        'book',
      );
      expect(bookFallback.sourceRect.x).toBeGreaterThanOrEqual(0);
      expect(bookFallback.sourceRect.y).toBeGreaterThanOrEqual(0);
      expect(bookFallback.sourceRect.width).toBeGreaterThan(0);
      expect(bookFallback.sourceRect.height).toBeGreaterThan(0);
      expect(bookFallback.sourceRect.x + bookFallback.sourceRect.width).toBeLessThanOrEqual(1920);
      expect(bookFallback.sourceRect.y + bookFallback.sourceRect.height).toBeLessThanOrEqual(1080);

      const barcodeFallback = computeGuideCropRect(
        { left: 0, top: 0, width: 300, height: 400 },
        zeroRect,
        1280,
        720,
        STEP_ROI_PADDING.barcode,
        'barcode',
      );
      expect(barcodeFallback.sourceRect.height).toBeLessThan(720);
      expect(barcodeFallback.sourceRect.width).toBeGreaterThan(0);
      expect(barcodeFallback.normalizedRect.height).toBeGreaterThan(0);
      expect(barcodeFallback.normalizedRect.height).toBeLessThanOrEqual(1);
    });
  });

  describe('mapNormalizedRoiToStill', () => {
    it('scales proportionally when preview and still share the same aspect ratio (16:9 -> 16:9)', () => {
      const stillRect = mapNormalizedRoiToStill(
        { x: 0.25, y: 0.1, width: 0.5, height: 0.8 },
        1920,
        1080,
        3840,
        2160,
      );
      expect(stillRect).toEqual({
        x: 960,
        y: 216,
        width: 1920,
        height: 1728,
      });
    });

    it('center-fits 16:9 preview FOV inside 4:3 takePhoto() still before applying normalizedRect', () => {
      // 16:9 preview inside 4000x3000 (4:3) still -> fovW = 4000, fovH = 2250, fovY = 375
      const stillRect = mapNormalizedRoiToStill(
        { x: 0.25, y: 0.1, width: 0.5, height: 0.8 },
        1920,
        1080,
        4000,
        3000,
      );
      expect(stillRect).toEqual({
        x: 1000,
        y: 600, // 375 + 0.1 * 2250
        width: 2000,
        height: 1800, // 0.8 * 2250
      });
    });

    it('center-fits 4:3 preview FOV inside 16:9 still before applying normalizedRect', () => {
      // 4:3 preview inside 3840x2160 (16:9) still -> fovH = 2160, fovW = 2880, fovX = 480
      const stillRect = mapNormalizedRoiToStill(
        { x: 0.25, y: 0.1, width: 0.5, height: 0.8 },
        1600,
        1200,
        3840,
        2160,
      );
      expect(stillRect).toEqual({
        x: 1200, // 480 + 0.25 * 2880
        y: 216,
        width: 1440, // 0.5 * 2880
        height: 1728, // 0.8 * 2160
      });
    });
  });
});
