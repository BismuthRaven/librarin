import { clampPixelRect, type PixelRect } from '../camera/roiGeometry';

export interface ZslFrameEntry {
  timestampMs: number;
  bitmap: ImageBitmap;
  score: number;
  cropped?: boolean;
}

/**
 * Bounded Zero-Shutter-Lag (ZSL) ring buffer holding recent full-resolution
 * ImageBitmap frames on the main thread. Evicted bitmaps are immediately
 * `.close()`-d to keep GPU/RAM usage bounded (~25-35 MB at 4 frames).
 */
export class ZslFrameBuffer {
  private readonly maxSize: number;
  private entries: ZslFrameEntry[] = [];

  constructor(maxSize = 4) {
    this.maxSize = Math.max(1, maxSize);
  }

  size(): number {
    return this.entries.length;
  }

  push(
    timestampMs: number,
    bitmap: ImageBitmap,
    score = 0,
    cropped = false,
  ): void {
    this.entries.push({ timestampMs, bitmap, score, cropped });
    while (this.entries.length > this.maxSize) {
      const evicted = this.entries.shift();
      try {
        evicted?.bitmap.close();
      } catch {
        // Ignore already-closed bitmaps
      }
    }
  }

  updateScore(timestampMs: number, score: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i]!;
      if (entry.timestampMs === timestampMs) {
        entry.score = score;
        return;
      }
    }
  }

  /**
   * Returns the buffered entry closest to `targetTimestampMs` (within maxDeltaMs),
   * or the highest-scoring recent entry if no exact timestamp match exists.
   */
  findBest(targetTimestampMs?: number, maxAgeMs = 1500, nowMs = Date.now()): ZslFrameEntry | null {
    if (this.entries.length === 0) return null;

    if (targetTimestampMs !== undefined) {
      let exact: ZslFrameEntry | null = null;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const entry of this.entries) {
        const delta = Math.abs(entry.timestampMs - targetTimestampMs);
        if (delta < bestDelta) {
          bestDelta = delta;
          exact = entry;
        }
      }
      if (exact && bestDelta <= 250) {
        return exact;
      }
    }

    let best: ZslFrameEntry | null = null;
    for (const entry of this.entries) {
      if (nowMs - entry.timestampMs > maxAgeMs) continue;
      if (!best || entry.score > best.score || (entry.score === best.score && entry.timestampMs > best.timestampMs)) {
        best = entry;
      }
    }
    return best ?? this.entries[this.entries.length - 1] ?? null;
  }

  clear(): void {
    for (const entry of this.entries) {
      try {
        entry.bitmap.close();
      } catch {
        // Ignore already-closed bitmaps
      }
    }
    this.entries = [];
  }
}

/**
 * Snapshots a video element into an ImageBitmap, cropping to `cropRect` directly
 * when supported by `createImageBitmap(video, sx, sy, sw, sh)`. Falls back to
 * a full-frame `createImageBitmap(video)` if sub-rect arguments throw.
 */
export async function snapshotVideoBitmap(
  video: HTMLVideoElement,
  cropRect?: PixelRect,
): Promise<{ bitmap: ImageBitmap; cropped: boolean }> {
  if (cropRect && video.videoWidth > 0 && video.videoHeight > 0) {
    const clamped = clampPixelRect(cropRect, video.videoWidth, video.videoHeight);
    try {
      const bitmap = await createImageBitmap(
        video,
        clamped.x,
        clamped.y,
        clamped.width,
        clamped.height,
      );
      return { bitmap, cropped: true };
    } catch {
      // Fall back to full-frame bitmap if sub-rect createImageBitmap is unsupported
    }
  }

  const bitmap = await createImageBitmap(video);
  return { bitmap, cropped: false };
}

/**
 * Draws an ImageBitmap onto a reusable canvas (downscaling to maxDim if needed)
 * and extracts its ImageData for post-capture filtering/encoding.
 */
export function bitmapToImageData(
  bitmap: ImageBitmap,
  canvas: HTMLCanvasElement,
  maxDim = 1920,
  cropRect?: PixelRect,
): ImageData | null {
  const bw = bitmap.width;
  const bh = bitmap.height;
  if (!bw || !bh) return null;

  const crop = cropRect ? clampPixelRect(cropRect, bw, bh) : null;
  const srcW = crop ? crop.width : bw;
  const srcH = crop ? crop.height : bh;

  const scale = Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  const targetWidth = Math.max(1, Math.round(srcW * scale));
  const targetHeight = Math.max(1, Math.round(srcH * scale));

  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  if (crop) {
    ctx.drawImage(
      bitmap,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      targetWidth,
      targetHeight,
    );
  } else {
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
  }
  return ctx.getImageData(0, 0, targetWidth, targetHeight);
}
