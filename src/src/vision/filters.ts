import { toGrayscale } from './metrics';

function makeImageData(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): ImageData {
  if (typeof ImageData !== 'undefined') {
    const copy = new Uint8ClampedArray(data.length);
    copy.set(data);
    return new ImageData(copy, width, height);
  }
  return {
    data,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

/**
 * Computes integral images for fast O(1) box sums and squared sums.
 */
function buildIntegralImages(
  gray: Uint8Array,
  width: number,
  height: number,
): { integral: Float64Array; integralSq: Float64Array } {
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));
  const integralSq = new Float64Array(stride * (height + 1));

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSqSum = 0;
    const srcRow = y * width;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;

    for (let x = 0; x < width; x++) {
      const val = gray[srcRow + x]!;
      rowSum += val;
      rowSqSum += val * val;
      integral[dstRow + x + 1] = integral[prevRow + x + 1]! + rowSum;
      integralSq[dstRow + x + 1] = integralSq[prevRow + x + 1]! + rowSqSum;
    }
  }

  return { integral, integralSq };
}

function boxSum(
  integral: Float64Array,
  stride: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): number {
  return (
    integral[y1 * stride + x1]! -
    integral[y0 * stride + x1]! -
    integral[y1 * stride + x0]! +
    integral[y0 * stride + x0]!
  );
}

/**
 * Light auto-levels (percentile contrast stretch) + mild 3x3 unsharp mask,
 * preserving full color for book covers.
 */
export function enhanceColorCover(imageData: ImageData): ImageData {
  const { width, height, data } = imageData;
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return makeImageData(new Uint8ClampedArray(0), width, height);
  }

  // Build luminance histogram for 1% / 99% percentile stretch.
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < pixelCount; i++, p += 4) {
    const lum = (77 * data[p]! + 150 * data[p + 1]! + 29 * data[p + 2]!) >> 8;
    hist[lum] = (hist[lum] ?? 0) + 1;
  }

  const lowTarget = Math.floor(pixelCount * 0.01);
  const highTarget = Math.ceil(pixelCount * 0.99);

  let cum = 0;
  let lowVal = 0;
  for (let v = 0; v < 256; v++) {
    cum += hist[v]!;
    if (cum >= lowTarget) {
      lowVal = v;
      break;
    }
  }

  cum = 0;
  let highVal = 255;
  for (let v = 255; v >= 0; v--) {
    cum += hist[v]!;
    if (cum >= pixelCount - highTarget) {
      highVal = v;
      break;
    }
  }

  const stretched = new Uint8ClampedArray(data.length);
  const range = highVal - lowVal;
  if (range > 8) {
    const scale = 255 / range;
    for (let p = 0; p < data.length; p += 4) {
      stretched[p] = clampByte((data[p]! - lowVal) * scale);
      stretched[p + 1] = clampByte((data[p + 1]! - lowVal) * scale);
      stretched[p + 2] = clampByte((data[p + 2]! - lowVal) * scale);
      stretched[p + 3] = data[p + 3]!;
    }
  } else {
    stretched.set(data);
  }

  if (width < 3 || height < 3) {
    return makeImageData(stretched, width, height);
  }

  // Mild unsharp mask: out = orig + amount * (orig - blur3x3)
  const amount = 0.35;
  const out = new Uint8ClampedArray(stretched.length);
  out.set(stretched);

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = (y * width + x) * 4;
      for (let c = 0; c < 3; c++) {
        const center = stretched[idx + c]!;
        const blur =
          (stretched[((y - 1) * width + (x - 1)) * 4 + c]! +
            stretched[((y - 1) * width + x) * 4 + c]! +
            stretched[((y - 1) * width + (x + 1)) * 4 + c]! +
            stretched[(y * width + (x - 1)) * 4 + c]! +
            center +
            stretched[(y * width + (x + 1)) * 4 + c]! +
            stretched[((y + 1) * width + (x - 1)) * 4 + c]! +
            stretched[((y + 1) * width + x) * 4 + c]! +
            stretched[((y + 1) * width + (x + 1)) * 4 + c]!) /
          9;
        out[idx + c] = clampByte(center + amount * (center - blur));
      }
      out[idx + 3] = stretched[idx + 3]!;
    }
  }

  return makeImageData(out, width, height);
}

/**
 * Grayscale -> local illumination flattening -> Sauvola adaptive threshold
 * for crisp black-on-white OCR/barcode output.
 */
export function applyScannyFilter(imageData: ImageData): ImageData {
  const { width, height, data } = imageData;
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return makeImageData(new Uint8ClampedArray(0), width, height);
  }

  const gray = toGrayscale(data, width, height);
  const { integral: bgIntegral } = buildIntegralImages(gray, width, height);
  const stride = width + 1;

  // Illumination flattening using a large local background window
  const bgRadius = Math.max(12, Math.min(48, Math.round(Math.min(width, height) / 8)));
  const flattened = new Uint8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - bgRadius);
    const y1 = Math.min(height, y + bgRadius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - bgRadius);
      const x1 = Math.min(width, x + bgRadius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const bgMean = boxSum(bgIntegral, stride, x0, y0, x1, y1) / area;
      const val = gray[y * width + x]!;
      const normalized = bgMean > 1 ? (val / bgMean) * 235 : val;
      flattened[y * width + x] = clampByte(normalized);
    }
  }

  // Sauvola adaptive thresholding on the illumination-flattened image
  const { integral, integralSq } = buildIntegralImages(flattened, width, height);
  const winRadius = Math.max(7, Math.min(15, Math.round(Math.min(width, height) / 24)));
  const k = 0.22;
  const R = 128;

  const out = new Uint8ClampedArray(pixelCount * 4);

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - winRadius);
    const y1 = Math.min(height, y + winRadius + 1);
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - winRadius);
      const x1 = Math.min(width, x + winRadius + 1);
      const area = (x1 - x0) * (y1 - y0);
      const sum = boxSum(integral, stride, x0, y0, x1, y1);
      const sumSq = boxSum(integralSq, stride, x0, y0, x1, y1);
      const mean = sum / area;
      const variance = Math.max(0, sumSq / area - mean * mean);
      const stdDev = Math.sqrt(variance);
      const threshold = mean * (1 + k * (stdDev / R - 1));

      const idx = y * width + x;
      const bin = flattened[idx]! < threshold ? 0 : 255;
      const p = idx * 4;
      out[p] = bin;
      out[p + 1] = bin;
      out[p + 2] = bin;
      out[p + 3] = 255;
    }
  }

  return makeImageData(out, width, height);
}

const OCR_BORDER_PX = 12;

/**
 * Detects whether the inner ~70% ROI has light text on a dark background
 * using Otsu thresholding on a downsampled copy.
 */
function shouldInvertPolarity(
  gray: Uint8Array,
  width: number,
  height: number,
): boolean {
  const marginX = Math.floor(width * 0.15);
  const marginY = Math.floor(height * 0.15);
  const roiW = Math.max(1, width - marginX * 2);
  const roiH = Math.max(1, height - marginY * 2);

  const step = Math.max(1, Math.floor(Math.max(roiW, roiH) / 256));
  const hist = new Uint32Array(256);
  let total = 0;

  for (let y = marginY; y < marginY + roiH; y += step) {
    const row = y * width;
    for (let x = marginX; x < marginX + roiW; x += step) {
      const v = gray[row + x]!;
      hist[v] = (hist[v] ?? 0) + 1;
      total += 1;
    }
  }

  if (total === 0) return false;

  let sumAll = 0;
  for (let i = 0; i < 256; i++) {
    sumAll += i * hist[i]!;
  }

  let wB = 0;
  let sumB = 0;
  let maxBetween = -1;
  let bestT = 128;

  for (let t = 0; t < 256; t++) {
    const count = hist[t]!;
    if (count === 0) continue;
    wB += count;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * count;
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const between = wB * wF * diff * diff;
    if (between > maxBetween) {
      maxBetween = between;
      bestT = t;
    }
  }

  // Compute class counts and means split at bestT
  let darkCount = 0;
  let darkSum = 0;
  let lightCount = 0;
  let lightSum = 0;
  for (let i = 0; i < 256; i++) {
    const c = hist[i]!;
    if (i <= bestT) {
      darkCount += c;
      darkSum += i * c;
    } else {
      lightCount += c;
      lightSum += i * c;
    }
  }

  if (darkCount === 0 || lightCount === 0) return false;

  const darkMean = darkSum / darkCount;
  const lightMean = lightSum / lightCount;
  // Require meaningful contrast separation so flat uniform images aren't flipped arbitrarily
  if (lightMean - darkMean < 20) return false;

  // Text is the minority class; if light pixels are the minority, invert to dark-on-light
  return lightCount < darkCount;
}

/**
 * Estimates smooth background illumination via 1/4-scale morphological max
 * followed by separable box blur, then bilinearly upsampled to full size.
 */
function estimateBackgroundIllumination(
  gray: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const dsW = Math.max(1, Math.round(width / 4));
  const dsH = Math.max(1, Math.round(height / 4));
  const small = new Uint8Array(dsW * dsH);

  // Downsample with local max over each 4x4 block (approximates morphological closing
  // so dense text strokes don't pull the estimated background downward)
  for (let sy = 0; sy < dsH; sy++) {
    const y0 = Math.min(height - 1, Math.floor((sy * height) / dsH));
    const y1 = Math.min(height, Math.max(y0 + 1, Math.floor(((sy + 1) * height) / dsH)));
    for (let sx = 0; sx < dsW; sx++) {
      const x0 = Math.min(width - 1, Math.floor((sx * width) / dsW));
      const x1 = Math.min(width, Math.max(x0 + 1, Math.floor(((sx + 1) * width) / dsW)));
      let maxVal = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * width;
        for (let x = x0; x < x1; x++) {
          const v = gray[row + x]!;
          if (v > maxVal) maxVal = v;
        }
      }
      small[sy * dsW + sx] = maxVal;
    }
  }

  // Separable box blur on the 1/4-scale background map
  const blurRadius = Math.max(3, Math.min(16, Math.round(Math.min(dsW, dsH) / 10)));
  const horiz = new Float32Array(dsW * dsH);
  const blurred = new Float32Array(dsW * dsH);

  for (let y = 0; y < dsH; y++) {
    const row = y * dsW;
    for (let x = 0; x < dsW; x++) {
      const x0 = Math.max(0, x - blurRadius);
      const x1 = Math.min(dsW - 1, x + blurRadius);
      let sum = 0;
      for (let k = x0; k <= x1; k++) {
        sum += small[row + k]!;
      }
      horiz[row + x] = sum / (x1 - x0 + 1);
    }
  }

  for (let x = 0; x < dsW; x++) {
    for (let y = 0; y < dsH; y++) {
      const y0 = Math.max(0, y - blurRadius);
      const y1 = Math.min(dsH - 1, y + blurRadius);
      let sum = 0;
      for (let k = y0; k <= y1; k++) {
        sum += horiz[k * dsW + x]!;
      }
      blurred[y * dsW + x] = sum / (y1 - y0 + 1);
    }
  }

  // Bilinearly upsample to full resolution
  const bg = new Uint8Array(width * height);
  const scaleX = dsW > 1 ? (dsW - 1) / Math.max(1, width - 1) : 0;
  const scaleY = dsH > 1 ? (dsH - 1) / Math.max(1, height - 1) : 0;

  for (let y = 0; y < height; y++) {
    const fy = y * scaleY;
    const y0 = Math.floor(fy);
    const y1 = Math.min(dsH - 1, y0 + 1);
    const wy = fy - y0;
    const row0 = y0 * dsW;
    const row1 = y1 * dsW;
    const dstRow = y * width;

    for (let x = 0; x < width; x++) {
      const fx = x * scaleX;
      const x0 = Math.floor(fx);
      const x1 = Math.min(dsW - 1, x0 + 1);
      const wx = fx - x0;

      const v00 = blurred[row0 + x0]!;
      const v10 = blurred[row0 + x1]!;
      const v01 = blurred[row1 + x0]!;
      const v11 = blurred[row1 + x1]!;

      const top = v00 + (v10 - v00) * wx;
      const bot = v01 + (v11 - v01) * wx;
      bg[dstRow + x] = clampByte(top + (bot - top) * wy);
    }
  }

  return bg;
}

/**
 * OCR preprocessing pipeline:
 * Grayscale -> auto-polarity (inner 70% ROI) -> 1/4-scale flat-field illumination
 * normalization -> gentle 1%-99% percentile contrast stretch -> 12px white border.
 * Preserves anti-aliased grayscale gradients (no hard binarization, no unsharp mask).
 */
export function prepareOcrImage(
  imageData: ImageData,
  borderPx = OCR_BORDER_PX,
): ImageData {
  const { width, height, data } = imageData;
  const pixelCount = width * height;
  if (pixelCount === 0) {
    return makeImageData(new Uint8ClampedArray(0), width, height);
  }

  const gray = toGrayscale(data, width, height);

  if (shouldInvertPolarity(gray, width, height)) {
    for (let i = 0; i < pixelCount; i++) {
      gray[i] = 255 - gray[i]!;
    }
  }

  const bg = estimateBackgroundIllumination(gray, width, height);
  const flattened = new Uint8Array(pixelCount);
  const hist = new Uint32Array(256);

  for (let i = 0; i < pixelCount; i++) {
    const bgVal = bg[i]!;
    const val = bgVal > 1 ? clampByte((gray[i]! / bgVal) * 235) : gray[i]!;
    flattened[i] = val;
    hist[val] = (hist[val] ?? 0) + 1;
  }

  // Gentle 1% - 99% percentile contrast stretch
  const lowTarget = Math.floor(pixelCount * 0.01);
  const highTarget = Math.ceil(pixelCount * 0.99);

  let cum = 0;
  let lowVal = 0;
  for (let v = 0; v < 256; v++) {
    cum += hist[v]!;
    if (cum >= lowTarget) {
      lowVal = v;
      break;
    }
  }

  cum = 0;
  let highVal = 255;
  for (let v = 255; v >= 0; v--) {
    cum += hist[v]!;
    if (cum >= pixelCount - highTarget) {
      highVal = v;
      break;
    }
  }

  const range = highVal - lowVal;
  const scale = range > 8 ? 255 / range : 0;

  const pad = Math.max(0, Math.round(borderPx));
  const outW = width + pad * 2;
  const outH = height + pad * 2;
  const out = new Uint8ClampedArray(outW * outH * 4);
  // Fill entire buffer with solid white (255, 255, 255, 255) so borders are white
  out.fill(255);

  for (let y = 0; y < height; y++) {
    const srcRow = y * width;
    const dstRow = (y + pad) * outW + pad;
    for (let x = 0; x < width; x++) {
      const raw = flattened[srcRow + x]!;
      const v = scale > 0 ? clampByte((raw - lowVal) * scale) : raw;
      const p = (dstRow + x) * 4;
      out[p] = v;
      out[p + 1] = v;
      out[p + 2] = v;
      out[p + 3] = 255;
    }
  }

  return makeImageData(out, outW, outH);
}

/**
 * Downscales an ImageData to fit within maxDim and encodes to a Blob.
 * Uses OffscreenCanvas in Worker contexts and HTMLCanvasElement on main thread.
 */
export async function createThumbnailBlob(
  imageData: ImageData,
  maxDim: number,
  mimeType: 'image/jpeg' | 'image/png',
  quality = 0.82,
): Promise<Blob> {
  const { width, height } = imageData;
  if (width <= 0 || height <= 0) {
    throw new Error('Cannot create thumbnail from empty ImageData.');
  }

  const scale =
    maxDim > 0 && Math.max(width, height) > maxDim
      ? maxDim / Math.max(width, height)
      : 1;
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  if (typeof OffscreenCanvas !== 'undefined') {
    const srcCanvas = new OffscreenCanvas(width, height);
    const srcCtx = srcCanvas.getContext('2d');
    if (!srcCtx) {
      throw new Error('Could not initialize OffscreenCanvas 2D context.');
    }
    srcCtx.putImageData(imageData, 0, 0);

    if (targetWidth === width && targetHeight === height) {
      return srcCanvas.convertToBlob({ type: mimeType, quality });
    }

    const dstCanvas = new OffscreenCanvas(targetWidth, targetHeight);
    const dstCtx = dstCanvas.getContext('2d');
    if (!dstCtx) {
      throw new Error('Could not initialize destination OffscreenCanvas context.');
    }
    dstCtx.drawImage(srcCanvas, 0, 0, targetWidth, targetHeight);
    return dstCanvas.convertToBlob({ type: mimeType, quality });
  }

  if (typeof document !== 'undefined') {
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = width;
    srcCanvas.height = height;
    const srcCtx = srcCanvas.getContext('2d');
    if (!srcCtx) {
      throw new Error('Could not initialize HTMLCanvasElement 2D context.');
    }
    srcCtx.putImageData(imageData, 0, 0);

    let outCanvas = srcCanvas;
    if (targetWidth !== width || targetHeight !== height) {
      outCanvas = document.createElement('canvas');
      outCanvas.width = targetWidth;
      outCanvas.height = targetHeight;
      const dstCtx = outCanvas.getContext('2d');
      if (!dstCtx) {
        throw new Error('Could not initialize destination HTMLCanvasElement context.');
      }
      dstCtx.drawImage(srcCanvas, 0, 0, targetWidth, targetHeight);
    }

    return new Promise<Blob>((resolve, reject) => {
      outCanvas.toBlob(
        (blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error('Canvas toBlob returned null.'));
          }
        },
        mimeType,
        quality,
      );
    });
  }

  throw new Error('No Canvas implementation available to encode thumbnail.');
}
