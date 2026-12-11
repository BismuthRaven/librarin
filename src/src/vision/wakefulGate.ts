import type { PixelRect } from '../camera/roiGeometry';
import {
  computeDHash,
  computeFrameDiff,
  hammingDistance64,
} from './metrics';

export type WakeState = 'active' | 'doze';

export interface WakefulGateOptions {
  /** Consecutive low-motion ms before entering DOZE (uncalibrated). Default: 4500. */
  idleToDozeMs?: number;
  /** Consecutive empty-desk ms before entering DOZE (calibrated). Default: 1200. */
  emptyToDozeMs?: number;
  /** Mean abs frame diff below this counts as static. Default: 2.5. */
  staticDiffThreshold?: number;
  /** Mean abs frame diff above this immediately wakes from DOZE. Default: 4.5. */
  wakeDiffThreshold?: number;
  /** Per-pixel luma-normalized diff threshold vs calibrated bg. Default: 20. */
  bgPixelDiffThreshold?: number;
  /** Foreground pixel ratio below which stage is considered empty. Default: 0.08. */
  emptyFgRatio?: number;
  /** Foreground pixel ratio above which stage is considered occupied (hysteresis). Default: 0.14. */
  presentFgRatio?: number;
  /** Slow EMA alpha applied to bg ONLY while confirmed empty. Default: 0.03. */
  emptyBgEmaAlpha?: number;
  /** Edge-energy delta threshold for low-contrast same-color subjects. Default: 2.5. */
  edgeEnergyDeltaThreshold?: number;
  /** Number of frames averaged during empty-desk calibration. Default: 5. */
  calibrationFrameCount?: number;
}

export interface WakefulEvaluateOptions {
  /** Whether uncalibrated motion-only doze is permitted on the current step/state. Default: true. */
  canDoze?: boolean;
}

export interface WakefulProbeResult {
  state: WakeState;
  /** True when a calibrated background exists and the center patch matches the empty desk. */
  isEmptyBackground: boolean;
  /** Frame-to-frame mean abs diff on the center probe. */
  probeMotion: number;
  /** Fraction [0..1] of center-probe pixels differing from calibrated bg (0 if uncalibrated). */
  foregroundRatio: number;
  /** True when calibration is active. */
  calibrated: boolean;
}

export interface CalibrationPushResult {
  done: boolean;
  progress: number;
}

const DEFAULT_OPTIONS: Required<WakefulGateOptions> = {
  idleToDozeMs: 4500,
  emptyToDozeMs: 1200,
  staticDiffThreshold: 2.5,
  wakeDiffThreshold: 4.5,
  bgPixelDiffThreshold: 20,
  emptyFgRatio: 0.08,
  presentFgRatio: 0.14,
  emptyBgEmaAlpha: 0.03,
  edgeEnergyDeltaThreshold: 2.5,
  calibrationFrameCount: 5,
};

const LIGHTING_SHIFT_FG_RATIO = 0.85;
const LIGHTING_SHIFT_MAX_DHASH_DIST = 6;
const LIGHTING_SHIFT_REBASELINE_ALPHA = 0.25;
const MAX_RESAMPLE_DIM_DELTA = 4;

/**
 * Shrinks a guide ROI rect by `insetFraction` per side (default 0.2 → inner 60% × 60%)
 * so edges and desk-border activity are excluded from wake/presence math.
 * Always returns a valid integer rect clamped to at least 1×1 inside `roi`.
 */
export function computeInnerCenterRect(
  roi: PixelRect,
  insetFraction = 0.2,
): PixelRect {
  const safeX = Number.isFinite(roi.x) ? Math.round(roi.x) : 0;
  const safeY = Number.isFinite(roi.y) ? Math.round(roi.y) : 0;
  const safeW = Number.isFinite(roi.width) ? Math.max(1, Math.round(roi.width)) : 1;
  const safeH = Number.isFinite(roi.height) ? Math.max(1, Math.round(roi.height)) : 1;

  const frac = Number.isFinite(insetFraction)
    ? Math.max(0, Math.min(0.49, insetFraction))
    : 0.2;

  const innerW = Math.max(1, Math.min(safeW, Math.round(safeW * (1 - 2 * frac))));
  const innerH = Math.max(1, Math.min(safeH, Math.round(safeH * (1 - 2 * frac))));
  const offsetX = Math.floor((safeW - innerW) / 2);
  const offsetY = Math.floor((safeH - innerH) / 2);

  return {
    x: safeX + offsetX,
    y: safeY + offsetY,
    width: innerW,
    height: innerH,
  };
}

/**
 * Computes probe dimensions scaled to fit within `maxDim` while preserving aspect ratio.
 */
export function computeProbeDimensions(
  rect: PixelRect,
  maxDim = 64,
): { width: number; height: number } {
  const srcW = Math.max(1, Math.round(rect.width));
  const srcH = Math.max(1, Math.round(rect.height));
  const scale = Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  };
}

/**
 * Subsamples the inner center patch of an RGBA frame directly into a tiny grayscale
 * probe buffer (`targetWidth × targetHeight`) without any extra canvas/getImageData call.
 */
export function extractCenterGrayscaleProbe(
  rgba: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  targetWidth: number,
  targetHeight: number,
  insetFraction = 0.2,
): Uint8Array {
  if (
    srcWidth <= 0 ||
    srcHeight <= 0 ||
    targetWidth <= 0 ||
    targetHeight <= 0 ||
    rgba.length < srcWidth * srcHeight * 4
  ) {
    return new Uint8Array(0);
  }

  const inner = computeInnerCenterRect(
    { x: 0, y: 0, width: srcWidth, height: srcHeight },
    insetFraction,
  );
  const out = new Uint8Array(targetWidth * targetHeight);

  const cellW = inner.width / targetWidth;
  const cellH = inner.height / targetHeight;
  const stepX = Math.max(1, Math.floor(cellW / 3));
  const stepY = Math.max(1, Math.floor(cellH / 3));

  for (let ty = 0; ty < targetHeight; ty++) {
    const sy0 = inner.y + Math.floor(ty * cellH);
    const sy1 = Math.min(
      srcHeight,
      Math.max(sy0 + 1, inner.y + Math.floor((ty + 1) * cellH)),
    );
    const outRow = ty * targetWidth;

    for (let tx = 0; tx < targetWidth; tx++) {
      const sx0 = inner.x + Math.floor(tx * cellW);
      const sx1 = Math.min(
        srcWidth,
        Math.max(sx0 + 1, inner.x + Math.floor((tx + 1) * cellW)),
      );

      let lumSum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += stepY) {
        const rowOffset = sy * srcWidth;
        for (let sx = sx0; sx < sx1; sx += stepX) {
          const p = (rowOffset + sx) * 4;
          lumSum +=
            (77 * (rgba[p] ?? 0) +
              150 * (rgba[p + 1] ?? 0) +
              29 * (rgba[p + 2] ?? 0)) >>
            8;
          count++;
        }
      }
      out[outRow + tx] = count > 0 ? Math.round(lumSum / count) : 0;
    }
  }

  return out;
}

/**
 * Cheap horizontal + vertical mean gradient magnitude on a tiny grayscale probe.
 * Helps detect low-contrast objects with similar mean brightness to the desk
 * (e.g. a white paperback placed on a white desk).
 */
export function computeEdgeEnergy(
  gray: Uint8Array,
  width: number,
  height: number,
): number {
  if (width < 2 || height < 2 || gray.length < width * height) {
    return 0;
  }

  let sum = 0;
  let count = 0;
  for (let y = 0; y < height - 1; y++) {
    const row = y * width;
    const nextRow = row + width;
    for (let x = 0; x < width - 1; x++) {
      const idx = row + x;
      const c = gray[idx]!;
      sum += Math.abs(gray[idx + 1]! - c) + Math.abs(gray[nextRow + x]! - c);
      count += 2;
    }
  }

  return count > 0 ? sum / count : 0;
}

function computeMean(buf: ArrayLike<number>, length: number): number {
  if (length <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < length; i++) {
    sum += buf[i] ?? 0;
  }
  return sum / length;
}

function resampleGrayNearest(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) {
    return src;
  }
  const out = new Uint8Array(dstW * dstH);
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / dstH));
    const srcRow = sy * srcW;
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / dstW));
      out[dstRow + x] = src[srcRow + sx]!;
    }
  }
  return out;
}

function floatToUint8(src: Float32Array): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    const v = Math.round(src[i]!);
    out[i] = v < 0 ? 0 : v > 255 ? 255 : v;
  }
  return out;
}

export class WakefulGate {
  private readonly opts: Required<WakefulGateOptions>;

  private state: WakeState = 'active';
  private prevGray: Uint8Array | null = null;
  private prevWidth = 0;
  private prevHeight = 0;

  private staticSinceMs: number | null = null;
  private emptySinceMs: number | null = null;

  // Calibration accumulator
  private calibrating = false;
  private accum: Float64Array | null = null;
  private accumCount = 0;
  private accumWidth = 0;
  private accumHeight = 0;

  // Calibrated background model
  private calibrated = false;
  private bgGray: Float32Array | null = null;
  private bgWidth = 0;
  private bgHeight = 0;
  private bgMean = 0;
  private bgDHash = 0n;
  private bgEdgeEnergy = 0;
  private lastEmptyState = false;

  constructor(options: WakefulGateOptions = {}) {
    this.opts = {
      ...DEFAULT_OPTIONS,
      ...options,
    };
  }

  getState(): WakeState {
    return this.state;
  }

  isCalibrating(): boolean {
    return this.calibrating;
  }

  isCalibrated(): boolean {
    return this.calibrated;
  }

  /** Read-only copy of the current calibrated background luma buffer (for diagnostics/tests). */
  getBackgroundSnapshot(): Float32Array | null {
    return this.bgGray ? new Float32Array(this.bgGray) : null;
  }

  /** Explicitly wakes the gate to ACTIVE and resets idle/empty timers. */
  wake(): void {
    this.state = 'active';
    this.staticSinceMs = null;
    this.emptySinceMs = null;
  }

  /** Begins a fresh N-frame empty-desk calibration sequence. */
  beginCalibration(): void {
    this.calibrating = true;
    this.accum = null;
    this.accumCount = 0;
    this.accumWidth = 0;
    this.accumHeight = 0;
    this.wake();
  }

  /** Feeds one center-patch grayscale frame into the active calibration sequence. */
  pushCalibrationFrame(
    gray: Uint8Array,
    width: number,
    height: number,
  ): CalibrationPushResult {
    const len = width * height;
    if (!this.calibrating || width <= 0 || height <= 0 || gray.length < len) {
      return { done: false, progress: 0 };
    }

    if (!this.accum || this.accumWidth !== width || this.accumHeight !== height) {
      this.accum = new Float64Array(len);
      this.accumWidth = width;
      this.accumHeight = height;
      this.accumCount = 0;
    }

    for (let i = 0; i < len; i++) {
      this.accum[i]! += gray[i]!;
    }
    this.accumCount += 1;

    const targetCount = Math.max(1, this.opts.calibrationFrameCount);
    if (this.accumCount >= targetCount) {
      const bg = new Float32Array(len);
      for (let i = 0; i < len; i++) {
        bg[i] = this.accum[i]! / this.accumCount;
      }

      this.bgGray = bg;
      this.bgWidth = width;
      this.bgHeight = height;
      this.refreshBgDerivedMetrics();

      this.calibrating = false;
      this.calibrated = true;
      this.lastEmptyState = true;
      this.accum = null;
      this.accumCount = 0;
      this.emptySinceMs = null;
      this.staticSinceMs = null;

      this.prevGray = new Uint8Array(gray.subarray(0, len));
      this.prevWidth = width;
      this.prevHeight = height;

      return { done: true, progress: 1 };
    }

    return {
      done: false,
      progress: Math.min(1, this.accumCount / targetCount),
    };
  }

  /** Clears the calibrated empty-desk background and any in-progress calibration. */
  clearCalibration(): void {
    this.calibrating = false;
    this.calibrated = false;
    this.accum = null;
    this.accumCount = 0;
    this.accumWidth = 0;
    this.accumHeight = 0;
    this.bgGray = null;
    this.bgWidth = 0;
    this.bgHeight = 0;
    this.bgMean = 0;
    this.bgDHash = 0n;
    this.bgEdgeEnergy = 0;
    this.lastEmptyState = false;
    this.emptySinceMs = null;
  }

  /**
   * Evaluates one tiny center-patch grayscale probe and updates ACTIVE ↔ DOZE state.
   */
  evaluate(
    probeGray: Uint8Array,
    width: number,
    height: number,
    nowMs: number,
    options?: WakefulEvaluateOptions,
  ): WakefulProbeResult {
    const canDoze = options?.canDoze ?? true;
    const len = width * height;

    if (width <= 0 || height <= 0 || probeGray.length < len) {
      return {
        state: this.state,
        isEmptyBackground: false,
        probeMotion: 0,
        foregroundRatio: 0,
        calibrated: this.calibrated,
      };
    }

    const frameView =
      probeGray.length === len ? probeGray : probeGray.subarray(0, len);

    let probeMotion = 0;
    if (
      this.prevGray !== null &&
      this.prevWidth === width &&
      this.prevHeight === height
    ) {
      probeMotion = computeFrameDiff(this.prevGray, frameView);
    }
    this.prevGray = new Uint8Array(frameView);
    this.prevWidth = width;
    this.prevHeight = height;

    const geometryCompatible =
      this.calibrated &&
      this.bgGray !== null &&
      Math.abs(width - this.bgWidth) <= MAX_RESAMPLE_DIM_DELTA &&
      Math.abs(height - this.bgHeight) <= MAX_RESAMPLE_DIM_DELTA;

    if (geometryCompatible && this.bgGray !== null) {
      const cmpGray = resampleGrayNearest(
        frameView,
        width,
        height,
        this.bgWidth,
        this.bgHeight,
      );
      const cmpLen = this.bgWidth * this.bgHeight;
      const currMean = computeMean(cmpGray, cmpLen);
      const lumaOffset = currMean - this.bgMean;
      const pixelThresh = this.opts.bgPixelDiffThreshold;

      let fgCount = 0;
      for (let i = 0; i < cmpLen; i++) {
        const diff = Math.abs(cmpGray[i]! - lumaOffset - this.bgGray[i]!);
        if (diff > pixelThresh) {
          fgCount++;
        }
      }

      let foregroundRatio = cmpLen > 0 ? fgCount / cmpLen : 0;
      const currDHash = computeDHash(cmpGray, this.bgWidth, this.bgHeight);
      const dHashDist = hammingDistance64(currDHash, this.bgDHash);
      const currEdgeEnergy = computeEdgeEnergy(
        cmpGray,
        this.bgWidth,
        this.bgHeight,
      );
      const edgeDelta = Math.abs(currEdgeEnergy - this.bgEdgeEnergy);

      let isEmptyBackground: boolean;
      let isLightingShift = false;

      // Lighting / AE step guard: massive pixel shift with unchanged structure → re-baseline
      if (
        foregroundRatio > LIGHTING_SHIFT_FG_RATIO &&
        dHashDist <= LIGHTING_SHIFT_MAX_DHASH_DIST
      ) {
        this.applyBgEma(cmpGray, LIGHTING_SHIFT_REBASELINE_ALPHA);
        foregroundRatio = 0;
        isEmptyBackground = true;
        isLightingShift = true;
        this.lastEmptyState = true;
      } else {
        const presentEdgeThresh = Math.max(
          this.opts.edgeEnergyDeltaThreshold,
          this.bgEdgeEnergy * 0.25,
        );
        const emptyEdgeThresh = presentEdgeThresh * 0.7;

        if (this.lastEmptyState) {
          const occupied =
            foregroundRatio >= this.opts.presentFgRatio ||
            edgeDelta >= presentEdgeThresh;
          isEmptyBackground = !occupied;
        } else {
          isEmptyBackground =
            foregroundRatio < this.opts.emptyFgRatio &&
            edgeDelta < emptyEdgeThresh;
        }
        this.lastEmptyState = isEmptyBackground;

        // Strict foreground freeze: adapt bg ONLY while confirmed empty and static
        if (isEmptyBackground && probeMotion < this.opts.staticDiffThreshold) {
          this.applyBgEma(cmpGray, this.opts.emptyBgEmaAlpha);
        }
      }

      // State transitions (calibrated)
      if (this.state === 'doze') {
        if (
          !isLightingShift &&
          (probeMotion >= this.opts.wakeDiffThreshold ||
            !isEmptyBackground ||
            foregroundRatio >= this.opts.presentFgRatio)
        ) {
          this.state = 'active';
          this.emptySinceMs = null;
          this.staticSinceMs = null;
        }
      } else {
        if (isEmptyBackground) {
          this.staticSinceMs = null;
          if (this.emptySinceMs === null) {
            this.emptySinceMs = nowMs;
          } else if (nowMs - this.emptySinceMs >= this.opts.emptyToDozeMs) {
            this.state = 'doze';
          }
        } else {
          this.emptySinceMs = null;
          if (canDoze && probeMotion < this.opts.staticDiffThreshold) {
            if (this.staticSinceMs === null) {
              this.staticSinceMs = nowMs;
            } else if (nowMs - this.staticSinceMs >= this.opts.idleToDozeMs) {
              this.state = 'doze';
            }
          } else {
            this.staticSinceMs = null;
          }
        }
      }

      return {
        state: this.state,
        isEmptyBackground,
        probeMotion,
        foregroundRatio,
        calibrated: true,
      };
    }

    // Uncalibrated (or mismatched geometry) motion-only transitions
    if (this.state === 'doze') {
      if (probeMotion >= this.opts.wakeDiffThreshold) {
        this.state = 'active';
        this.staticSinceMs = null;
      }
    } else if (canDoze && probeMotion < this.opts.staticDiffThreshold) {
      if (this.staticSinceMs === null) {
        this.staticSinceMs = nowMs;
      } else if (nowMs - this.staticSinceMs >= this.opts.idleToDozeMs) {
        this.state = 'doze';
      }
    } else {
      this.staticSinceMs = null;
    }

    return {
      state: this.state,
      isEmptyBackground: false,
      probeMotion,
      foregroundRatio: 0,
      calibrated: this.calibrated,
    };
  }

  private applyBgEma(currGray: Uint8Array, alpha: number): void {
    if (!this.bgGray) return;
    const len = this.bgGray.length;
    const keep = 1 - alpha;
    for (let i = 0; i < len; i++) {
      this.bgGray[i] = this.bgGray[i]! * keep + currGray[i]! * alpha;
    }
    this.refreshBgDerivedMetrics();
  }

  private refreshBgDerivedMetrics(): void {
    if (!this.bgGray) return;
    const len = this.bgGray.length;
    this.bgMean = computeMean(this.bgGray, len);
    const bytes = floatToUint8(this.bgGray);
    this.bgDHash = computeDHash(bytes, this.bgWidth, this.bgHeight);
    this.bgEdgeEnergy = computeEdgeEnergy(bytes, this.bgWidth, this.bgHeight);
  }
}
