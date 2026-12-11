import { describe, expect, it, vi } from 'vitest';
import { BestShotController } from '../bestShotController';
import {
  computeCreteSharpness,
  computeDHash,
  computeExposureSanity,
  computeFrameDiff,
  computeLaplacianVariance,
  computeTiledLaplacianVariance,
  hammingDistance64,
  toGrayscale,
} from '../metrics';
import { ZslFrameBuffer } from '../zslBuffer';

function createCheckerboardGray(
  width: number,
  height: number,
  cellSize: number,
): Uint8Array {
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const cx = Math.floor(x / cellSize);
      const cy = Math.floor(y / cellSize);
      out[y * width + x] = (cx + cy) % 2 === 0 ? 20 : 235;
    }
  }
  return out;
}

function boxBlur3x3(
  src: Uint8Array,
  width: number,
  height: number,
  passes = 1,
): Uint8Array {
  let curr = new Uint8Array(src);
  for (let p = 0; p < passes; p++) {
    const next = new Uint8Array(curr.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let sum = 0;
        let count = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
              sum += curr[ny * width + nx]!;
              count++;
            }
          }
        }
        next[y * width + x] = Math.round(sum / count);
      }
    }
    curr = next;
  }
  return curr;
}

describe('vision metrics', () => {
  it('converts RGBA buffers to grayscale luminance', () => {
    const rgba = new Uint8ClampedArray([
      255, 0, 0, 255,
      0, 255, 0, 255,
      0, 0, 255, 255,
      255, 255, 255, 255,
    ]);
    const gray = toGrayscale(rgba, 2, 2);
    expect(gray.length).toBe(4);
    expect(gray[0]).toBe(76);
    expect(gray[1]).toBe(149);
    expect(gray[2]).toBe(28);
    expect(gray[3]).toBe(255);
  });

  it('scores sharp synthetic edges dramatically higher than blurred images', () => {
    const width = 64;
    const height = 64;
    const sharp = createCheckerboardGray(width, height, 4);
    const blurred = boxBlur3x3(sharp, width, height, 4);

    const sharpScore = computeLaplacianVariance(sharp, width, height);
    const blurredScore = computeLaplacianVariance(blurred, width, height);

    expect(sharpScore).toBeGreaterThan(1000);
    expect(sharpScore).toBeGreaterThan(blurredScore * 10);
  });

  it('computes zero motion for identical frames and positive motion for shifted frames', () => {
    const width = 32;
    const height = 32;
    const frameA = createCheckerboardGray(width, height, 4);
    const frameB = new Uint8Array(frameA);
    const frameC = new Uint8Array(frameA.length);
    for (let i = 0; i < frameA.length; i++) {
      frameC[i] = 255 - frameA[i]!;
    }

    expect(computeFrameDiff(frameA, frameB)).toBe(0);
    expect(computeFrameDiff(frameA, frameC)).toBeGreaterThan(200);
  });

  it('BestShotController picks the sharpest frame in a steady window and resets buffer', () => {
    const width = 48;
    const height = 48;
    const sharp = createCheckerboardGray(width, height, 4);
    const mediumBlur = boxBlur3x3(sharp, width, height, 1);
    const steadySharp = sharp;
    const steadySlightlyBlurred = new Uint8Array(sharp);
    // Slightly soften contrast in the interior so sharpness is measurably lower while motion stays tiny
    for (let i = 0; i < steadySlightlyBlurred.length; i++) {
      steadySlightlyBlurred[i] =
        steadySlightlyBlurred[i]! > 128
          ? steadySlightlyBlurred[i]! - 2
          : steadySlightlyBlurred[i]! + 2;
    }

    const controller = new BestShotController<{ id: string }>({
      bufferSize: 12,
      stabilityThreshold: 5,
      sharpnessThreshold: 50,
      holdDurationMs: 500,
    });

    // Frame 0: blurry baseline
    const c0 = controller.pushFrame({
      frame: { id: 's0-med' },
      gray: mediumBlur,
      width,
      height,
      timestampMs: 1000,
    });
    expect(c0.triggered).toBe(false);

    // Frame 1: sharp frame arrives with high motion relative to mediumBlur (resets steady window)
    const c1 = controller.pushFrame({
      frame: { id: 's1-sharp-move' },
      gray: steadySharp,
      width,
      height,
      timestampMs: 1200,
    });
    expect(c1.isSteady).toBe(false);
    expect(c1.triggered).toBe(false);

    // Frame 2: steady window starts at t=1400 with peak sharpness
    const c2 = controller.pushFrame({
      frame: { id: 's2-sharp-peak' },
      gray: steadySharp,
      width,
      height,
      timestampMs: 1400,
    });
    expect(c2.isSteady).toBe(true);
    expect(c2.triggered).toBe(false);

    // Frame 3: still steady at t=1650 (250ms < 500ms hold), slightly lower sharpness
    const c3 = controller.pushFrame({
      frame: { id: 's3-steady-mid' },
      gray: steadySlightlyBlurred,
      width,
      height,
      timestampMs: 1650,
    });
    expect(c3.isSteady).toBe(true);
    expect(c3.triggered).toBe(false);

    // Frame 4: holdDurationMs (500ms) reached at t=1950 -> triggers and picks s2-sharp-peak
    const c4 = controller.pushFrame({
      frame: { id: 's4-steady-trigger' },
      gray: steadySlightlyBlurred,
      width,
      height,
      timestampMs: 1950,
    });
    expect(c4.triggered).toBe(true);
    expect(c4.bestFrame?.frame.id).toBe('s2-sharp-peak');
    expect(controller.getBufferLength()).toBe(0);
  });

  it('BestShotController respects per-frame roi override for sharpness and motion', () => {
    const width = 48;
    const height = 48;
    const centerRoi = { x: 16, y: 16, width: 16, height: 16 };

    // Leave a 1px flat margin around centerRoi so the 3x3 Laplacian stays inside flat gray
    const makeFrame = (borderFlip: boolean): Uint8Array => {
      const buf = new Uint8Array(width * height);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const inFlatZone =
            x >= centerRoi.x - 1 &&
            x < centerRoi.x + centerRoi.width + 1 &&
            y >= centerRoi.y - 1 &&
            y < centerRoi.y + centerRoi.height + 1;
          if (inFlatZone) {
            buf[y * width + x] = 128;
          } else {
            const v = (x + y) % 2 === 0 ? 10 : 245;
            buf[y * width + x] = borderFlip ? 255 - v : v;
          }
        }
      }
      return buf;
    };

    const controller = new BestShotController<number>({
      stabilityThreshold: 5,
      sharpnessThreshold: 50,
      holdDurationMs: 500,
    });

    const f1 = controller.pushFrame({
      frame: 1,
      gray: makeFrame(false),
      width,
      height,
      timestampMs: 1000,
      roi: centerRoi,
    });
    const f2 = controller.pushFrame({
      frame: 2,
      gray: makeFrame(true),
      width,
      height,
      timestampMs: 1200,
      roi: centerRoi,
    });

    // Center ROI is completely flat and unchanged despite violent border changes
    expect(f1.sharpness).toBe(0);
    expect(f2.sharpness).toBe(0);
    expect(f2.motion).toBe(0);
    expect(f2.isSteady).toBe(true);
  });

  it('BestShotController prevents double-capture of the same subject until cooldown expires and scene changes', () => {
    const width = 48;
    const height = 48;
    const subjectA = createCheckerboardGray(width, height, 4);
    const subjectB = new Uint8Array(subjectA.length);
    for (let i = 0; i < subjectA.length; i++) {
      subjectB[i] = 255 - subjectA[i]!;
    }

    const controller = new BestShotController<{ id: string }>({
      stabilityThreshold: 5,
      sharpnessThreshold: 50,
      holdDurationMs: 500,
      cooldownMs: 1200,
      sceneChangeThreshold: 10,
    });

    // First capture of subject A
    controller.pushFrame({ frame: { id: 'a1' }, gray: subjectA, width, height, timestampMs: 1000 });
    const firstTrigger = controller.pushFrame({
      frame: { id: 'a2' },
      gray: subjectA,
      width,
      height,
      timestampMs: 1600,
    });
    expect(firstTrigger.triggered).toBe(true);

    // Same subject held still even after cooldown (t=3500 > 1600 + 1200) must NOT re-trigger
    const stillSame1 = controller.pushFrame({
      frame: { id: 'a3' },
      gray: subjectA,
      width,
      height,
      timestampMs: 3000,
    });
    expect(stillSame1.triggered).toBe(false);
    expect(stillSame1.waitingForNextSubject).toBe(true);

    const stillSame2 = controller.pushFrame({
      frame: { id: 'a4' },
      gray: subjectA,
      width,
      height,
      timestampMs: 3600,
    });
    expect(stillSame2.triggered).toBe(false);
    expect(stillSame2.waitingForNextSubject).toBe(true);

    // Subject changes to B -> clears gate, then holding steady triggers capture of B
    const changed = controller.pushFrame({
      frame: { id: 'b1' },
      gray: subjectB,
      width,
      height,
      timestampMs: 3800,
    });
    expect(changed.waitingForNextSubject).toBe(false);
    expect(changed.triggered).toBe(false);

    controller.pushFrame({
      frame: { id: 'b2' },
      gray: subjectB,
      width,
      height,
      timestampMs: 4000,
    });
    const secondTrigger = controller.pushFrame({
      frame: { id: 'b3' },
      gray: subjectB,
      width,
      height,
      timestampMs: 4600,
    });
    expect(secondTrigger.triggered).toBe(true);
    expect(['b2', 'b3']).toContain(secondTrigger.bestFrame?.frame.id);
  });

  it('computeDHash is invariant to uniform exposure shifts and separates distinct scenes', () => {
    const width = 90;
    const height = 80;
    const sceneA = new Uint8Array(width * height);
    const sceneABrighter = new Uint8Array(width * height);
    const sceneB = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // Horizontal gradient + vertical stripes (non-uniform pattern)
        const base = Math.min(200, Math.round((x / width) * 140) + ((Math.floor(x / 10) + Math.floor(y / 10)) % 2 === 0 ? 15 : 55));
        sceneA[y * width + x] = base;
        // Simulate auto-exposure / LED flicker (+35 uniform brightness shift)
        sceneABrighter[y * width + x] = Math.min(255, base + 35);
        // Inverted scene (flipped page)
        sceneB[y * width + x] = 255 - base;
      }
    }

    const hashA = computeDHash(sceneA, width, height);
    const hashABrighter = computeDHash(sceneABrighter, width, height);
    const hashB = computeDHash(sceneB, width, height);

    expect(hammingDistance64(hashA, hashABrighter)).toBe(0);
    expect(hammingDistance64(hashA, hashB)).toBeGreaterThanOrEqual(40);
  });

  it('BestShotController dHash gate ignores auto-exposure shifts on the same page', () => {
    const width = 90;
    const height = 80;
    const pageA = createCheckerboardGray(width, height, 10);
    // Shift every pixel by +20 (raw pixel diff = 20, which would have fooled computeFrameDiff >= 14)
    const pageAExposureShift = new Uint8Array(pageA.length);
    for (let i = 0; i < pageA.length; i++) {
      pageAExposureShift[i] = Math.min(255, pageA[i]! + 20);
    }

    const controller = new BestShotController<{ id: string }>({
      stabilityThreshold: 5,
      sharpnessThreshold: 50,
      holdDurationMs: 500,
      cooldownMs: 1200,
      sceneChangeThreshold: 10,
    });

    // Capture page A
    controller.pushFrame({ frame: { id: 'p1' }, gray: pageA, width, height, timestampMs: 1000 });
    const triggered = controller.pushFrame({ frame: { id: 'p2' }, gray: pageA, width, height, timestampMs: 1600 });
    expect(triggered.triggered).toBe(true);

    // After cooldown, an exposure shift of +20 on the same page must still stay gated
    const afterExposureShift = controller.pushFrame({
      frame: { id: 'p3' },
      gray: pageAExposureShift,
      width,
      height,
      timestampMs: 3200,
    });
    expect(afterExposureShift.waitingForNextSubject).toBe(true);
    expect(afterExposureShift.triggered).toBe(false);
  });

  it('computeTiledLaplacianVariance rewards a minimalist cover with a sharp title band', () => {
    const width = 90;
    const height = 90;
    const cover = new Uint8Array(width * height).fill(30); // Dark minimalist cover
    // Put crisp title edges only in the center 30x30 tile
    for (let y = 30; y < 60; y++) {
      for (let x = 30; x < 60; x++) {
        cover[y * width + x] = (Math.floor(x / 3) + Math.floor(y / 3)) % 2 === 0 ? 25 : 230;
      }
    }

    const globalScore = computeLaplacianVariance(cover, width, height);
    const tiledScore = computeTiledLaplacianVariance(cover, width, height);
    expect(tiledScore).toBeGreaterThan(globalScore * 2.5);
  });

  it('computeCreteSharpness separates sharp edges from blurred images', () => {
    const width = 64;
    const height = 64;
    const sharp = createCheckerboardGray(width, height, 4);
    const blurred = boxBlur3x3(sharp, width, height, 4);

    const sharpCrete = computeCreteSharpness(sharp, width, height);
    const blurredCrete = computeCreteSharpness(blurred, width, height);

    expect(sharpCrete).toBeGreaterThan(0.5);
    expect(sharpCrete).toBeGreaterThan(blurredCrete * 1.5);
  });

  it('computeExposureSanity detects specular glare and low-light scenes', () => {
    const width = 32;
    const height = 32;

    // 25% pure white glare patch
    const glareRgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      const isGlare = i < (width * height) / 4;
      glareRgba[p] = isGlare ? 255 : 120;
      glareRgba[p + 1] = isGlare ? 255 : 120;
      glareRgba[p + 2] = isGlare ? 255 : 120;
      glareRgba[p + 3] = 255;
    }
    const glareRes = computeExposureSanity(glareRgba, width, height);
    expect(glareRes.hasGlare).toBe(true);
    expect(glareRes.isLowLight).toBe(false);
    expect(glareRes.multiplier).toBeLessThan(1);

    // Dim room (< 50 luminance)
    const dimRgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      const p = i * 4;
      dimRgba[p] = 25;
      dimRgba[p + 1] = 25;
      dimRgba[p + 2] = 25;
      dimRgba[p + 3] = 255;
    }
    const dimRes = computeExposureSanity(dimRgba, width, height);
    expect(dimRes.isLowLight).toBe(true);
    expect(dimRes.hasGlare).toBe(false);
  });

  it('BestShotController leaky decay tolerates a single micro-tremor without resetting confidence to zero', () => {
    const width = 48;
    const height = 48;
    const sharp = createCheckerboardGray(width, height, 4);
    const jitter = new Uint8Array(sharp.length);
    for (let i = 0; i < sharp.length; i++) {
      // Shift by 18 gray levels to simulate a brief tremor
      jitter[i] = Math.min(255, Math.max(0, sharp[i]! + (i % 2 === 0 ? 18 : -18)));
    }

    const controller = new BestShotController<{ id: string }>({
      stabilityThreshold: 12,
      sharpnessThreshold: 50,
      holdDurationMs: 350,
    });

    controller.pushFrame({ frame: { id: 'f1' }, gray: sharp, width, height, timestampMs: 1000 });
    const f2 = controller.pushFrame({ frame: { id: 'f2' }, gray: sharp, width, height, timestampMs: 1140 });
    expect(f2.captureConfidence).toBeGreaterThan(0.5);

    // Brief tremor dips confidence gently rather than hard-resetting to 0
    const f3 = controller.pushFrame({ frame: { id: 'f3-jitter' }, gray: jitter, width, height, timestampMs: 1280 });
    expect(f3.captureConfidence).toBeGreaterThan(0.35);

    // Returning to steady recovers and triggers quickly
    controller.pushFrame({ frame: { id: 'f4' }, gray: sharp, width, height, timestampMs: 1420 });
    const f5 = controller.pushFrame({ frame: { id: 'f5' }, gray: sharp, width, height, timestampMs: 1560 });
    expect(f5.triggered).toBe(true);
  });

  it('ZslFrameBuffer bounds size, closes evicted bitmaps, and retrieves the best frame', () => {
    const makeMockBitmap = (id: number) => ({
      width: 1920,
      height: 1080,
      close: vi.fn(),
      id,
    }) as unknown as ImageBitmap & { close: ReturnType<typeof vi.fn>; id: number };

    const buf = new ZslFrameBuffer(3);
    const b1 = makeMockBitmap(1);
    const b2 = makeMockBitmap(2);
    const b3 = makeMockBitmap(3);
    const b4 = makeMockBitmap(4);

    buf.push(1000, b1, 0.7);
    buf.push(1150, b2, 0.95);
    buf.push(1300, b3, 0.8);
    expect(b1.close).not.toHaveBeenCalled();

    // Pushing 4th evicts and closes b1
    buf.push(1450, b4, 0.85);
    expect(buf.size()).toBe(3);
    expect(b1.close).toHaveBeenCalledTimes(1);

    // Exact timestamp match returns b3
    expect(buf.findBest(1310, 1500, 1500)?.bitmap).toBe(b3);
    // Without target timestamp, returns highest-scoring recent frame (b2)
    expect(buf.findBest(undefined, 1500, 1500)?.bitmap).toBe(b2);

    // clear() closes all remaining bitmaps
    buf.clear();
    expect(buf.size()).toBe(0);
    expect(b2.close).toHaveBeenCalledTimes(1);
    expect(b3.close).toHaveBeenCalledTimes(1);
    expect(b4.close).toHaveBeenCalledTimes(1);
  });
});
