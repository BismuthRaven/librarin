import type { ScanStageId } from '../types/settings';

export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NormalizedRect {
  x: number; // [0..1]
  y: number; // [0..1]
  width: number; // (0..1]
  height: number; // (0..1]
}

export interface DomRectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RoiPadding {
  x: number; // fractional per-side padding relative to guide width
  y: number; // fractional per-side padding relative to guide height
}

export interface GuideCropResult {
  sourceRect: PixelRect;
  normalizedRect: NormalizedRect;
}

export interface CoverTransform {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export const STEP_ROI_PADDING: Record<ScanStageId, RoiPadding> = {
  cover: { x: 0.05, y: 0.05 },
  blurb: { x: 0.06, y: 0.06 },
  info_page: { x: 0.06, y: 0.06 },
  barcode: { x: 0.08, y: 0.1 },
};

/**
 * Clamps a pixel rectangle into integer bounds within [0, maxWidth] x [0, maxHeight]
 * while guaranteeing width >= 1 and height >= 1.
 */
export function clampPixelRect(
  rect: PixelRect,
  maxWidth: number,
  maxHeight: number,
): PixelRect {
  const safeW = Math.max(1, Math.round(maxWidth));
  const safeH = Math.max(1, Math.round(maxHeight));

  const rawX = Number.isFinite(rect.x) ? rect.x : 0;
  const rawY = Number.isFinite(rect.y) ? rect.y : 0;
  const rawW = Number.isFinite(rect.width) ? Math.max(0, rect.width) : safeW;
  const rawH = Number.isFinite(rect.height) ? Math.max(0, rect.height) : safeH;

  const x1 = Math.max(0, Math.min(safeW - 1, Math.floor(rawX)));
  const y1 = Math.max(0, Math.min(safeH - 1, Math.floor(rawY)));
  const x2 = Math.max(x1 + 1, Math.min(safeW, Math.ceil(rawX + rawW)));
  const y2 = Math.max(y1 + 1, Math.min(safeH, Math.ceil(rawY + rawH)));

  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
  };
}

/**
 * Computes the CSS `object-fit: cover` (object-position: 50% 50%) transform
 * mapping video pixels into the rendered viewport box.
 */
export function computeCoverTransform(
  videoW: number,
  videoH: number,
  viewW: number,
  viewH: number,
): CoverTransform {
  if (
    !Number.isFinite(videoW) ||
    !Number.isFinite(videoH) ||
    !Number.isFinite(viewW) ||
    !Number.isFinite(viewH) ||
    videoW <= 0 ||
    videoH <= 0 ||
    viewW <= 0 ||
    viewH <= 0
  ) {
    return { scale: 1, offsetX: 0, offsetY: 0 };
  }

  const scale = Math.max(viewW / videoW, viewH / videoH);
  const offsetX = (videoW * scale - viewW) / 2;
  const offsetY = (videoH * scale - viewH) / 2;
  return { scale, offsetX, offsetY };
}

function isValidDomRect(
  rect: DomRectLike | null | undefined,
): rect is DomRectLike {
  return Boolean(
    rect &&
      Number.isFinite(rect.left) &&
      Number.isFinite(rect.top) &&
      Number.isFinite(rect.width) &&
      Number.isFinite(rect.height) &&
      rect.width > 0 &&
      rect.height > 0,
  );
}

/**
 * Maps a rendered framing-guide DOM rect into video-pixel coordinates under
 * `object-fit: cover`, expands it by per-side fractional padding, and clamps
 * cleanly to integer pixel bounds inside [0, videoW] x [0, videoH].
 */
export function computeGuideCropRect(
  videoRect: DomRectLike | null | undefined,
  guideRect: DomRectLike | null | undefined,
  videoW: number,
  videoH: number,
  padding: RoiPadding = { x: 0, y: 0 },
  fallbackMode: 'barcode' | 'book' = 'book',
): GuideCropResult {
  const safeW = Number.isFinite(videoW) && videoW > 0 ? Math.round(videoW) : 1;
  const safeH = Number.isFinite(videoH) && videoH > 0 ? Math.round(videoH) : 1;
  const padXFrac = Number.isFinite(padding.x) ? Math.max(0, padding.x) : 0;
  const padYFrac = Number.isFinite(padding.y) ? Math.max(0, padding.y) : 0;

  let rawRect: PixelRect;

  if (isValidDomRect(videoRect) && isValidDomRect(guideRect)) {
    const { scale, offsetX, offsetY } = computeCoverTransform(
      safeW,
      safeH,
      videoRect.width,
      videoRect.height,
    );

    const gx = guideRect.left - videoRect.left;
    const gy = guideRect.top - videoRect.top;

    const sx = (gx + offsetX) / scale;
    const sy = (gy + offsetY) / scale;
    const sw = guideRect.width / scale;
    const sh = guideRect.height / scale;

    const padX = padXFrac * sw;
    const padY = padYFrac * sh;

    rawRect = {
      x: sx - padX,
      y: sy - padY,
      width: sw + padX * 2,
      height: sh + padY * 2,
    };
  } else {
    // Safe centered fallback when DOM layout rects are unavailable (e.g. headless tests)
    const baseWFrac = fallbackMode === 'barcode' ? 0.88 : 0.88;
    const baseHFrac = fallbackMode === 'barcode' ? 0.48 : 0.9;
    const sw = safeW * baseWFrac;
    const sh = safeH * baseHFrac;
    const padX = padXFrac * sw;
    const padY = padYFrac * sh;
    const totalW = sw + padX * 2;
    const totalH = sh + padY * 2;
    rawRect = {
      x: (safeW - totalW) / 2,
      y: (safeH - totalH) / 2,
      width: totalW,
      height: totalH,
    };
  }

  const sourceRect = clampPixelRect(rawRect, safeW, safeH);
  const normalizedRect: NormalizedRect = {
    x: sourceRect.x / safeW,
    y: sourceRect.y / safeH,
    width: sourceRect.width / safeW,
    height: sourceRect.height / safeH,
  };

  return { sourceRect, normalizedRect };
}

/**
 * Maps a preview-normalized crop onto an ImageCapture.takePhoto() still whose
 * aspect ratio may differ from the preview stream (e.g. 16:9 preview vs 4:3 still).
 */
export function mapNormalizedRoiToStill(
  normalizedRect: NormalizedRect,
  previewW: number,
  previewH: number,
  stillW: number,
  stillH: number,
): PixelRect {
  const safeStillW =
    Number.isFinite(stillW) && stillW > 0 ? Math.round(stillW) : 1;
  const safeStillH =
    Number.isFinite(stillH) && stillH > 0 ? Math.round(stillH) : 1;

  let fovX = 0;
  let fovY = 0;
  let fovW = safeStillW;
  let fovH = safeStillH;

  if (
    Number.isFinite(previewW) &&
    Number.isFinite(previewH) &&
    previewW > 0 &&
    previewH > 0
  ) {
    const previewAspect = previewW / previewH;
    const stillAspect = safeStillW / safeStillH;

    if (previewAspect > stillAspect) {
      fovW = safeStillW;
      fovH = safeStillW / previewAspect;
      fovX = 0;
      fovY = (safeStillH - fovH) / 2;
    } else {
      fovH = safeStillH;
      fovW = safeStillH * previewAspect;
      fovX = (safeStillW - fovW) / 2;
      fovY = 0;
    }
  }

  const rawX1 = fovX + normalizedRect.x * fovW;
  const rawY1 = fovY + normalizedRect.y * fovH;
  const rawX2 = fovX + (normalizedRect.x + normalizedRect.width) * fovW;
  const rawY2 = fovY + (normalizedRect.y + normalizedRect.height) * fovH;

  const x1 = Math.max(0, Math.min(safeStillW - 1, Math.round(rawX1)));
  const y1 = Math.max(0, Math.min(safeStillH - 1, Math.round(rawY1)));
  const x2 = Math.max(x1 + 1, Math.min(safeStillW, Math.round(rawX2)));
  const y2 = Math.max(y1 + 1, Math.min(safeStillH, Math.round(rawY2)));

  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
  };
}
