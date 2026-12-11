export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function toGrayscale(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  if (width <= 0 || height <= 0) {
    return new Uint8Array(0);
  }

  const pixelCount = Math.min(width * height, Math.floor(rgba.length / 4));
  const gray = new Uint8Array(pixelCount);

  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    const r = rgba[p] ?? 0;
    const g = rgba[p + 1] ?? 0;
    const b = rgba[p + 2] ?? 0;
    gray[i] = (77 * r + 150 * g + 29 * b) >> 8;
  }

  return gray;
}

export function computeLaplacianVariance(
  gray: Uint8Array,
  width: number,
  height: number,
  roi?: Rect,
): number {
  if (width < 3 || height < 3 || gray.length < width * height) {
    return 0;
  }

  const x0 = roi ? Math.max(1, Math.floor(roi.x)) : 1;
  const y0 = roi ? Math.max(1, Math.floor(roi.y)) : 1;
  const x1 = roi
    ? Math.min(width - 1, Math.floor(roi.x + roi.width))
    : width - 1;
  const y1 = roi
    ? Math.min(height - 1, Math.floor(roi.y + roi.height))
    : height - 1;

  if (x1 <= x0 || y1 <= y0) {
    return 0;
  }

  let sum = 0;
  let sumSq = 0;
  let count = 0;

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x;
      const center = gray[idx]!;
      const lap =
        gray[idx - width]! +
        gray[idx + width]! +
        gray[idx - 1]! +
        gray[idx + 1]! -
        4 * center;
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }

  if (count === 0) {
    return 0;
  }

  const mean = sum / count;
  const variance = sumSq / count - mean * mean;
  return variance > 0 ? variance : 0;
}

export function computeFrameDiff(
  prevGray: Uint8Array,
  currGray: Uint8Array,
  roi?: Rect,
  width?: number,
): number {
  const len = Math.min(prevGray.length, currGray.length);
  if (len === 0) {
    return 0;
  }

  if (roi && width && width > 0) {
    const height = Math.floor(len / width);
    const x0 = Math.max(0, Math.floor(roi.x));
    const y0 = Math.max(0, Math.floor(roi.y));
    const x1 = Math.min(width, Math.floor(roi.x + roi.width));
    const y1 = Math.min(height, Math.floor(roi.y + roi.height));

    if (x1 <= x0 || y1 <= y0) {
      return 0;
    }

    let diffSum = 0;
    let count = 0;
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x++) {
        const idx = rowOffset + x;
        diffSum += Math.abs(currGray[idx]! - prevGray[idx]!);
        count++;
      }
    }

    return count > 0 ? diffSum / count : 0;
  }

  let diffSum = 0;
  for (let i = 0; i < len; i++) {
    diffSum += Math.abs(currGray[i]! - prevGray[i]!);
  }

  return diffSum / len;
}

/**
 * Computes a 64-bit horizontal difference hash (dHash) by sampling a 9x8 grid
 * over the ROI (or full image) and comparing adjacent column averages.
 * Exposure- and uniform-brightness-invariant for scene-change detection.
 */
export function computeDHash(
  gray: Uint8Array,
  width: number,
  height: number,
  roi?: Rect,
): bigint {
  if (width <= 0 || height <= 0 || gray.length < width * height) {
    return 0n;
  }

  const x0 = roi ? Math.max(0, Math.floor(roi.x)) : 0;
  const y0 = roi ? Math.max(0, Math.floor(roi.y)) : 0;
  const x1 = roi ? Math.min(width, Math.floor(roi.x + roi.width)) : width;
  const y1 = roi ? Math.min(height, Math.floor(roi.y + roi.height)) : height;
  const roiW = x1 - x0;
  const roiH = y1 - y0;

  if (roiW <= 0 || roiH <= 0) {
    return 0n;
  }

  const cols = 9;
  const rows = 8;
  const grid = new Float64Array(cols * rows);

  for (let gy = 0; gy < rows; gy++) {
    const sy0 = y0 + Math.floor((gy * roiH) / rows);
    const sy1 = Math.max(sy0 + 1, y0 + Math.floor(((gy + 1) * roiH) / rows));
    for (let gx = 0; gx < cols; gx++) {
      const sx0 = x0 + Math.floor((gx * roiW) / cols);
      const sx1 = Math.max(sx0 + 1, x0 + Math.floor(((gx + 1) * roiW) / cols));

      let sum = 0;
      let count = 0;
      for (let y = sy0; y < sy1 && y < y1; y++) {
        const rowOffset = y * width;
        for (let x = sx0; x < sx1 && x < x1; x++) {
          sum += gray[rowOffset + x]!;
          count++;
        }
      }
      grid[gy * cols + gx] = count > 0 ? sum / count : 0;
    }
  }

  let hash = 0n;
  for (let gy = 0; gy < rows; gy++) {
    const rowOffset = gy * cols;
    for (let gx = 0; gx < cols - 1; gx++) {
      hash <<= 1n;
      if (grid[rowOffset + gx]! > grid[rowOffset + gx + 1]!) {
        hash |= 1n;
      }
    }
  }

  return hash;
}

export function hammingDistance64(a: bigint, b: bigint): number {
  let x = (a ^ b) & 0xffffffffffffffffn;
  let count = 0;
  while (x !== 0n) {
    x &= x - 1n;
    count++;
  }
  return count;
}

/**
 * Computes Laplacian variance across a grid of tiles (default 3x3) and returns
 * the mean of the top-K sharpest tiles so minimalist covers with small titles
 * aren't diluted by blank margins.
 */
export function computeTiledLaplacianVariance(
  gray: Uint8Array,
  width: number,
  height: number,
  roi?: Rect,
  gridSize = 3,
  topK = 3,
): number {
  if (width < 3 || height < 3 || gray.length < width * height) {
    return 0;
  }

  const x0 = roi ? Math.max(1, Math.floor(roi.x)) : 1;
  const y0 = roi ? Math.max(1, Math.floor(roi.y)) : 1;
  const x1 = roi
    ? Math.min(width - 1, Math.floor(roi.x + roi.width))
    : width - 1;
  const y1 = roi
    ? Math.min(height - 1, Math.floor(roi.y + roi.height))
    : height - 1;

  const roiW = x1 - x0;
  const roiH = y1 - y0;
  if (roiW <= 0 || roiH <= 0) {
    return 0;
  }

  if (roiW < gridSize * 3 || roiH < gridSize * 3) {
    return computeLaplacianVariance(gray, width, height, roi);
  }

  const tileScores: number[] = [];
  for (let ty = 0; ty < gridSize; ty++) {
    const ty0 = y0 + Math.floor((ty * roiH) / gridSize);
    const ty1 = y0 + Math.floor(((ty + 1) * roiH) / gridSize);
    for (let tx = 0; tx < gridSize; tx++) {
      const tx0 = x0 + Math.floor((tx * roiW) / gridSize);
      const tx1 = x0 + Math.floor(((tx + 1) * roiW) / gridSize);
      tileScores.push(
        computeLaplacianVariance(gray, width, height, {
          x: tx0,
          y: ty0,
          width: tx1 - tx0,
          height: ty1 - ty0,
        }),
      );
    }
  }

  tileScores.sort((a, b) => b - a);
  const take = Math.min(Math.max(1, topK), tileScores.length);
  let sum = 0;
  for (let i = 0; i < take; i++) {
    sum += tileScores[i]!;
  }
  return sum / take;
}

/**
 * Crete et al. (2007) perceptual sharpness score in [0, 1].
 * Compares absolute pixel differences before and after a 1D low-pass blur so
 * optical sharpness is measured independently of cover artwork density.
 */
export function computeCreteSharpness(
  gray: Uint8Array,
  width: number,
  height: number,
  roi?: Rect,
): number {
  if (width < 5 || height < 5 || gray.length < width * height) {
    return 0;
  }

  const x0 = roi ? Math.max(2, Math.floor(roi.x)) : 2;
  const y0 = roi ? Math.max(2, Math.floor(roi.y)) : 2;
  const x1 = roi
    ? Math.min(width - 2, Math.floor(roi.x + roi.width))
    : width - 2;
  const y1 = roi
    ? Math.min(height - 2, Math.floor(roi.y + roi.height))
    : height - 2;

  if (x1 <= x0 + 1 || y1 <= y0 + 1) {
    return 0;
  }

  let sFVer = 0;
  let sVVer = 0;
  let sFHor = 0;
  let sVHor = 0;

  for (let y = y0; y < y1; y++) {
    const row = y * width;
    const prevRow = (y - 1) * width;
    const nextRow = (y + 1) * width;
    const prev2Row = (y - 2) * width;
    const next2Row = (y + 2) * width;

    for (let x = x0; x < x1; x++) {
      const c = gray[row + x]!;
      const left = gray[row + x - 1]!;
      const right = gray[row + x + 1]!;
      const up = gray[prevRow + x]!;
      const down = gray[nextRow + x]!;

      // Original gradients
      const dHor = Math.abs(c - left);
      const dVer = Math.abs(c - up);

      // 3-tap horizontal blur at x and x-1
      const bHorC = (left + c + right) / 3;
      const bHorL = (gray[row + x - 2]! + left + c) / 3;
      const dBHor = Math.abs(bHorC - bHorL);

      // 3-tap vertical blur at y and y-1
      const bVerC = (up + c + down) / 3;
      const bVerU = (gray[prev2Row + x]! + up + c) / 3;
      const dBVer = Math.abs(bVerC - bVerU);

      // Suppress flat noise floors (< 2 gray levels)
      if (dHor > 2) {
        sFHor += dHor;
        if (dHor > dBHor) sVHor += dHor - dBHor;
      }
      if (dVer > 2) {
        sFVer += dVer;
        if (dVer > dBVer) sVVer += dVer - dBVer;
      }
      // Keep next2Row referenced only if needed in future; currently unused
      void next2Row;
    }
  }

  const ratioHor = sFHor > 0 ? sVHor / sFHor : 0;
  const ratioVer = sFVer > 0 ? sVVer / sFVer : 0;
  // Raw Crete sharpness ratio peaks around ~0.65-0.75 on crisp edges -> map to [0, 1]
  const raw = Math.max(ratioHor, ratioVer);
  return Math.max(0, Math.min(1, raw / 0.65));
}

export interface ExposureSanity {
  /** Fraction [0, 1] of ROI pixels that are clipped specular glare (bright & desaturated). */
  glareRatio: number;
  /** Mean ROI luminance in [0, 255]. */
  meanLuminance: number;
  /** True when specular glare exceeds threshold (e.g. glossy dust jacket). */
  hasGlare: boolean;
  /** True when scene is dim enough to suggest enabling the torch. */
  isLowLight: boolean;
  /** Soft multiplier in [0.6, 1.0] applied to frameScore. */
  multiplier: number;
}

/**
 * Computes lightweight exposure & specular glare metrics on the RGBA ROI.
 */
export function computeExposureSanity(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  roi?: Rect,
): ExposureSanity {
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return {
      glareRatio: 0,
      meanLuminance: 128,
      hasGlare: false,
      isLowLight: false,
      multiplier: 1,
    };
  }

  const x0 = roi ? Math.max(0, Math.floor(roi.x)) : 0;
  const y0 = roi ? Math.max(0, Math.floor(roi.y)) : 0;
  const x1 = roi ? Math.min(width, Math.floor(roi.x + roi.width)) : width;
  const y1 = roi ? Math.min(height, Math.floor(roi.y + roi.height)) : height;

  if (x1 <= x0 || y1 <= y0) {
    return {
      glareRatio: 0,
      meanLuminance: 128,
      hasGlare: false,
      isLowLight: false,
      multiplier: 1,
    };
  }

  let lumSum = 0;
  let glareCount = 0;
  let count = 0;

  // Subsample by 2 for speed (<0.2ms on 320px proxy)
  for (let y = y0; y < y1; y += 2) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x += 2) {
      const p = (rowOffset + x) * 4;
      const r = rgba[p] ?? 0;
      const g = rgba[p + 1] ?? 0;
      const b = rgba[p + 2] ?? 0;
      const lum = (77 * r + 150 * g + 29 * b) >> 8;
      lumSum += lum;

      if (lum > 245) {
        const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
        const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
        if (maxC - minC < 20) {
          glareCount++;
        }
      }
      count++;
    }
  }

  if (count === 0) {
    return {
      glareRatio: 0,
      meanLuminance: 128,
      hasGlare: false,
      isLowLight: false,
      multiplier: 1,
    };
  }

  const glareRatio = glareCount / count;
  const meanLuminance = lumSum / count;
  const hasGlare = glareRatio > 0.12;
  const isLowLight = meanLuminance < 50;

  let multiplier = 1;
  if (glareRatio > 0.12) {
    const glarePenalty = Math.min(0.4, (glareRatio - 0.12) * 1.4);
    multiplier = Math.max(0.6, 1 - glarePenalty);
  }

  return {
    glareRatio,
    meanLuminance,
    hasGlare,
    isLowLight,
    multiplier,
  };
}
