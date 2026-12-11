import { describe, expect, it } from 'vitest';
import {
  WakefulGate,
  computeEdgeEnergy,
  computeInnerCenterRect,
  computeProbeDimensions,
  extractCenterGrayscaleProbe,
} from '../wakefulGate';

const W = 64;
const H = 48;

function makeDeskFrame(baseLuma = 120, textureAmp = 10): Uint8Array {
  const buf = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      // Mild deterministic wood-grain-like gradient/stripes
      const wave = Math.round(
        Math.sin((x + y * 0.5) * 0.35) * textureAmp +
          Math.cos(y * 0.25) * (textureAmp * 0.5),
      );
      const val = baseLuma + wave;
      buf[y * W + x] = Math.max(0, Math.min(255, val));
    }
  }
  return buf;
}

function makeFrameWithObject(
  desk: Uint8Array,
  objLuma = 30,
  marginX = 12,
  marginY = 8,
): Uint8Array {
  const buf = new Uint8Array(desk);
  for (let y = marginY; y < H - marginY; y++) {
    for (let x = marginX; x < W - marginX; x++) {
      // Book cover with distinct luma and subtle cover text lines
      const stripe = (y % 4 === 0 && x % 3 === 0) ? 20 : 0;
      buf[y * W + x] = Math.max(0, Math.min(255, objLuma + stripe));
    }
  }
  return buf;
}

function shiftBrightness(frame: Uint8Array, delta: number): Uint8Array {
  const out = new Uint8Array(frame.length);
  for (let i = 0; i < frame.length; i++) {
    out[i] = Math.max(0, Math.min(255, frame[i]! + delta));
  }
  return out;
}

function calibrateGate(gate: WakefulGate, frames: Uint8Array[]): void {
  gate.beginCalibration();
  for (let i = 0; i < frames.length; i++) {
    const res = gate.pushCalibrationFrame(frames[i]!, W, H);
    if (i < frames.length - 1) {
      expect(res.done).toBe(false);
    } else {
      expect(res.done).toBe(true);
      expect(res.progress).toBe(1);
    }
  }
}

describe('computeInnerCenterRect', () => {
  it('returns the inner 60% x 60% center patch by default (insetFraction = 0.2)', () => {
    const inner = computeInnerCenterRect({
      x: 100,
      y: 200,
      width: 1000,
      height: 500,
    });
    expect(inner).toEqual({
      x: 300,
      y: 300,
      width: 600,
      height: 300,
    });
  });

  it('clamps safely to >= 1x1 on tiny or degenerate rects', () => {
    expect(
      computeInnerCenterRect({ x: 10, y: 20, width: 1, height: 1 }),
    ).toEqual({ x: 10, y: 20, width: 1, height: 1 });

    const twoByTwo = computeInnerCenterRect({
      x: 5,
      y: 8,
      width: 2,
      height: 2,
    });
    expect(twoByTwo.width).toBeGreaterThanOrEqual(1);
    expect(twoByTwo.height).toBeGreaterThanOrEqual(1);
    expect(twoByTwo.x).toBeGreaterThanOrEqual(5);
    expect(twoByTwo.x + twoByTwo.width).toBeLessThanOrEqual(7);
    expect(twoByTwo.y).toBeGreaterThanOrEqual(8);
    expect(twoByTwo.y + twoByTwo.height).toBeLessThanOrEqual(10);

    const zeroRect = computeInnerCenterRect({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    });
    expect(zeroRect.width).toBe(1);
    expect(zeroRect.height).toBe(1);
  });
});

describe('computeProbeDimensions & extractCenterGrayscaleProbe', () => {
  it('scales probe dimensions to <= 64px max dim preserving aspect ratio', () => {
    expect(computeProbeDimensions({ x: 0, y: 0, width: 640, height: 480 }, 64)).toEqual({
      width: 64,
      height: 48,
    });
    expect(computeProbeDimensions({ x: 0, y: 0, width: 300, height: 600 }, 64)).toEqual({
      width: 32,
      height: 64,
    });
  });

  it('samples only the inner center patch and ignores bright border activity', () => {
    const srcW = 100;
    const srcH = 100;
    const rgba = new Uint8ClampedArray(srcW * srcH * 4);
    for (let y = 0; y < srcH; y++) {
      for (let x = 0; x < srcW; x++) {
        const inCenter = x >= 20 && x < 80 && y >= 20 && y < 80;
        const v = inCenter ? 40 : 240;
        const p = (y * srcW + x) * 4;
        rgba[p] = v;
        rgba[p + 1] = v;
        rgba[p + 2] = v;
        rgba[p + 3] = 255;
      }
    }

    const probe = extractCenterGrayscaleProbe(rgba, srcW, srcH, 16, 16, 0.2);
    expect(probe.length).toBe(16 * 16);
    for (let i = 0; i < probe.length; i++) {
      expect(probe[i]).toBeLessThanOrEqual(45);
    }
  });
});

describe('WakefulGate — uncalibrated motion doze', () => {
  it('stays active while moving, enters doze after idleToDozeMs when canDoze=true, and wakes on motion or wake()', () => {
    const gate = new WakefulGate({
      idleToDozeMs: 4500,
      staticDiffThreshold: 2.5,
      wakeDiffThreshold: 4.5,
    });

    const f1 = makeDeskFrame(110);
    const f2 = makeDeskFrame(130);

    // Alternating moving frames stay active indefinitely
    let res = gate.evaluate(f1, W, H, 0, { canDoze: true });
    expect(res.state).toBe('active');
    res = gate.evaluate(f2, W, H, 2000, { canDoze: true });
    expect(res.state).toBe('active');
    expect(res.probeMotion).toBeGreaterThan(4.5);
    res = gate.evaluate(f1, W, H, 5000, { canDoze: true });
    expect(res.state).toBe('active');

    // Static frames start counting idle time
    res = gate.evaluate(f1, W, H, 6000, { canDoze: true });
    expect(res.state).toBe('active');
    expect(res.probeMotion).toBe(0);

    res = gate.evaluate(f1, W, H, 10000, { canDoze: true });
    expect(res.state).toBe('active'); // 4000ms < 4500ms

    res = gate.evaluate(f1, W, H, 10500, { canDoze: true });
    expect(res.state).toBe('doze'); // 4500ms reached

    // Motion spike immediately wakes from doze
    res = gate.evaluate(f2, W, H, 11000, { canDoze: true });
    expect(res.state).toBe('active');
    expect(res.probeMotion).toBeGreaterThanOrEqual(4.5);

    // Go back to doze, then test explicit wake()
    gate.evaluate(f2, W, H, 12000, { canDoze: true });
    res = gate.evaluate(f2, W, H, 16600, { canDoze: true });
    expect(res.state).toBe('doze');

    gate.wake();
    expect(gate.getState()).toBe('active');
    res = gate.evaluate(f2, W, H, 16700, { canDoze: true });
    expect(res.state).toBe('active');
  });

  it('does not doze when canDoze is false (e.g. holding a book steady on an uncalibrated book step)', () => {
    const gate = new WakefulGate({ idleToDozeMs: 1000 });
    const staticFrame = makeDeskFrame(120);

    for (let t = 0; t <= 10000; t += 500) {
      const res = gate.evaluate(staticFrame, W, H, t, { canDoze: false });
      expect(res.state).toBe('active');
    }
  });
});

describe('WakefulGate — calibrated empty-desk detection', () => {
  it('averages 5 calibration frames, reports isEmptyBackground=true on empty desk, and dozes after emptyToDozeMs', () => {
    const gate = new WakefulGate({ emptyToDozeMs: 1200 });
    const calFrames = [
      makeDeskFrame(118),
      makeDeskFrame(120),
      makeDeskFrame(122),
      makeDeskFrame(119),
      makeDeskFrame(121),
    ];

    calibrateGate(gate, calFrames);
    expect(gate.isCalibrated()).toBe(true);
    expect(gate.isCalibrating()).toBe(false);

    const empty = makeDeskFrame(120);
    let res = gate.evaluate(empty, W, H, 1000, { canDoze: false });
    expect(res.calibrated).toBe(true);
    expect(res.isEmptyBackground).toBe(true);
    expect(res.state).toBe('active');

    res = gate.evaluate(empty, W, H, 2100, { canDoze: false });
    expect(res.state).toBe('active'); // 1100ms < 1200ms

    res = gate.evaluate(empty, W, H, 2200, { canDoze: false });
    expect(res.isEmptyBackground).toBe(true);
    expect(res.state).toBe('doze');
  });

  it('wakes immediately and sets isEmptyBackground=false when an object is placed in the center patch', () => {
    const gate = new WakefulGate({ emptyToDozeMs: 1000 });
    const desk = makeDeskFrame(130);
    calibrateGate(gate, [desk, desk, desk, desk, desk]);

    gate.evaluate(desk, W, H, 0, { canDoze: false });
    let res = gate.evaluate(desk, W, H, 1200, { canDoze: false });
    expect(res.state).toBe('doze');
    expect(res.isEmptyBackground).toBe(true);

    const withBook = makeFrameWithObject(desk, 35);
    res = gate.evaluate(withBook, W, H, 1700, { canDoze: false });
    expect(res.isEmptyBackground).toBe(false);
    expect(res.foregroundRatio).toBeGreaterThanOrEqual(0.14);
    expect(res.state).toBe('active');
  });

  it('ignores uniform global brightness / AE shifts (+35 added to all pixels)', () => {
    const gate = new WakefulGate({ emptyToDozeMs: 1000 });
    const desk = makeDeskFrame(100, 15);
    calibrateGate(gate, [desk, desk, desk, desk, desk]);

    const brighterDesk = shiftBrightness(desk, 35);
    const res = gate.evaluate(brighterDesk, W, H, 500, { canDoze: false });
    expect(res.isEmptyBackground).toBe(true);
    expect(res.foregroundRatio).toBeLessThan(0.08);
  });

  it('detects a low-contrast textured object with the same mean brightness via edge-energy delta', () => {
    const gate = new WakefulGate({
      bgPixelDiffThreshold: 20,
      edgeEnergyDeltaThreshold: 2.5,
    });

    // Flat white desk (uniform 210)
    const whiteDesk = new Uint8Array(W * H).fill(210);
    calibrateGate(gate, [
      whiteDesk,
      whiteDesk,
      whiteDesk,
      whiteDesk,
      whiteDesk,
    ]);

    // White paperback on white desk: exact same mean brightness (210),
    // subtle ±10 print/text pattern (< bgPixelDiffThreshold of 20!)
    const whiteBook = new Uint8Array(W * H).fill(210);
    for (let y = 6; y < H - 6; y++) {
      for (let x = 8; x < W - 8; x++) {
        whiteBook[y * W + x] = (x + y) % 2 === 0 ? 200 : 220;
      }
    }

    expect(computeEdgeEnergy(whiteDesk, W, H)).toBe(0);
    expect(computeEdgeEnergy(whiteBook, W, H)).toBeGreaterThan(5);

    const res = gate.evaluate(whiteBook, W, H, 500, { canDoze: false });
    expect(res.foregroundRatio).toBe(0); // All pixel diffs are <= 10 < 20
    expect(res.isEmptyBackground).toBe(false); // Detected via edge energy!
    expect(res.state).toBe('active');
  });

  it('strictly freezes bgGray while a resting object is present and never absorbs it', () => {
    const gate = new WakefulGate({ emptyBgEmaAlpha: 0.05 });
    const desk = makeDeskFrame(140, 12);
    calibrateGate(gate, [desk, desk, desk, desk, desk]);

    const beforeBg = gate.getBackgroundSnapshot();
    expect(beforeBg).not.toBeNull();

    const bookFrame = makeFrameWithObject(desk, 25);
    for (let i = 0; i < 60; i++) {
      const res = gate.evaluate(bookFrame, W, H, i * 200, { canDoze: false });
      expect(res.isEmptyBackground).toBe(false);
    }

    const afterBg = gate.getBackgroundSnapshot();
    expect(afterBg).toEqual(beforeBg);
  });

  it('absorbs slow background drift while confirmed empty via emptyBgEmaAlpha', () => {
    const gate = new WakefulGate({
      emptyBgEmaAlpha: 0.1,
      staticDiffThreshold: 2.5,
    });
    const desk = makeDeskFrame(120, 8);
    calibrateGate(gate, [desk, desk, desk, desk, desk]);

    const initialBg = gate.getBackgroundSnapshot()!;
    const initialVal = initialBg[0]!;

    // Gradually drift desk brightness by +1 per step (small motion < staticDiffThreshold)
    for (let step = 1; step <= 10; step++) {
      const drifted = shiftBrightness(desk, step);
      const res = gate.evaluate(drifted, W, H, step * 500, { canDoze: false });
      expect(res.isEmptyBackground).toBe(true);
    }

    const updatedBg = gate.getBackgroundSnapshot()!;
    expect(updatedBg[0]!).toBeGreaterThan(initialVal + 2);
  });

  it('re-baselines bgGray on a global contrast/lighting step with unchanged structure instead of false-waking', () => {
    const gate = new WakefulGate({ emptyToDozeMs: 500 });
    // Two-tone desk with clear left-to-right structure
    const desk = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        desk[y * W + x] = x < W / 2 ? 80 : 120;
      }
    }
    calibrateGate(gate, [desk, desk, desk, desk, desk]);
    gate.evaluate(desk, W, H, 0, { canDoze: false });
    const dozeRes = gate.evaluate(desk, W, H, 600, { canDoze: false });
    expect(dozeRes.state).toBe('doze');

    // Global contrast boost (e.g. bright lamp turned on): identical structure (dHash distance = 0)
    // and 100% (>85%) of pixels deviate by >20 from mean-centered bg
    const litDesk = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        litDesk[y * W + x] = x < W / 2 ? 10 : 250;
      }
    }

    const beforeBg = gate.getBackgroundSnapshot()!;
    const res = gate.evaluate(litDesk, W, H, 1100, { canDoze: false });
    expect(res.state).toBe('doze');
    expect(res.isEmptyBackground).toBe(true);
    expect(res.foregroundRatio).toBe(0);
    const afterBg = gate.getBackgroundSnapshot()!;
    expect(afterBg[W - 1]!).toBeGreaterThan(beforeBg[W - 1]! + 20);
  });

  it('clearCalibration resets calibration state and falls back to motion-only behavior', () => {
    const gate = new WakefulGate();
    const desk = makeDeskFrame(120);
    calibrateGate(gate, [desk, desk, desk, desk, desk]);
    expect(gate.isCalibrated()).toBe(true);

    gate.clearCalibration();
    expect(gate.isCalibrated()).toBe(false);
    expect(gate.isCalibrating()).toBe(false);
    expect(gate.getBackgroundSnapshot()).toBeNull();

    const res = gate.evaluate(desk, W, H, 500, { canDoze: false });
    expect(res.calibrated).toBe(false);
    expect(res.isEmptyBackground).toBe(false);
  });
});
