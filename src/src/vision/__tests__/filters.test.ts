import { describe, expect, it } from 'vitest';
import {
  applyScannyFilter,
  enhanceColorCover,
  prepareOcrImage,
} from '../filters';

function makeSyntheticImageData(
  width: number,
  height: number,
  fillFn: (x: number, y: number) => [number, number, number, number],
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fillFn(x, y);
      const p = (y * width + x) * 4;
      data[p] = r;
      data[p + 1] = g;
      data[p + 2] = b;
      data[p + 3] = a;
    }
  }
  return {
    data,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

describe('vision filters', () => {
  it('enhanceColorCover stretches low-contrast color range while preserving color channels', () => {
    const input = makeSyntheticImageData(32, 32, (x) => {
      // Narrow dynamic range [80..150] with distinct red/blue tint
      const base = 80 + Math.round((x / 31) * 70);
      return [base, Math.max(60, base - 20), Math.min(180, base + 20), 255];
    });

    const output = enhanceColorCover(input);
    expect(output.width).toBe(32);
    expect(output.height).toBe(32);

    let minVal = 255;
    let maxVal = 0;
    for (let i = 0; i < output.data.length; i += 4) {
      minVal = Math.min(minVal, output.data[i]!);
      maxVal = Math.max(maxVal, output.data[i]!);
    }

    expect(minVal).toBeLessThan(45);
    expect(maxVal).toBeGreaterThan(220);
    // Preserves color ordering (blue > red > green)
    const midIdx = (16 * 32 + 16) * 4;
    expect(output.data[midIdx + 2]!).toBeGreaterThan(output.data[midIdx]!);
    expect(output.data[midIdx]!).toBeGreaterThan(output.data[midIdx + 1]!);
  });

  it('applyScannyFilter outputs crisp binary black-on-white pixels even under uneven lighting', () => {
    const width = 64;
    const height = 64;
    // Simulate a dark-text stripe on a shaded gradient page
    const input = makeSyntheticImageData(width, height, (x, y) => {
      const bg = 130 + Math.round((x / (width - 1)) * 100);
      const isText = y >= 24 && y <= 34 && x >= 16 && x <= 48;
      const val = isText ? Math.max(20, bg - 95) : bg;
      return [val, val, val, 255];
    });

    const output = applyScannyFilter(input);
    expect(output.width).toBe(width);
    expect(output.height).toBe(height);

    // Every pixel must be strictly 0 or 255
    for (let i = 0; i < output.data.length; i += 4) {
      const r = output.data[i]!;
      const g = output.data[i + 1]!;
      const b = output.data[i + 2]!;
      expect(r === 0 || r === 255).toBe(true);
      expect(g).toBe(r);
      expect(b).toBe(r);
      expect(output.data[i + 3]).toBe(255);
    }

    // Center of text block should be black (0)
    const textIdx = (29 * width + 32) * 4;
    expect(output.data[textIdx]).toBe(0);

    // Background corner should be white (255)
    const bgIdx = (4 * width + 4) * 4;
    expect(output.data[bgIdx]).toBe(255);
  });

  describe('prepareOcrImage', () => {
    it('keeps dark-on-light text dark-on-light, preserves grayscale gradients, and adds a 12px white border', () => {
      const width = 80;
      const height = 80;
      // Light background with a dark text stroke and anti-aliased edge pixels
      const input = makeSyntheticImageData(width, height, (x, y) => {
        const bg = 175 + Math.round((x / (width - 1)) * 55);
        const inCore = y >= 32 && y <= 44 && x >= 22 && x <= 58;
        const inEdge =
          !inCore && y >= 30 && y <= 46 && x >= 20 && x <= 60;
        const val = inCore ? 35 : inEdge ? 120 : bg;
        return [val, val, val, 255];
      });

      const output = prepareOcrImage(input);
      expect(output.width).toBe(width + 24);
      expect(output.height).toBe(height + 24);

      // Border pixels must be pure white
      expect(output.data[0]).toBe(255);
      expect(output.data[1]).toBe(255);
      expect(output.data[2]).toBe(255);
      const bottomRight = ((output.height - 1) * output.width + (output.width - 1)) * 4;
      expect(output.data[bottomRight]).toBe(255);

      // Text core is dark, background is light
      const textCore = ((38 + 12) * output.width + (40 + 12)) * 4;
      const bgSample = ((10 + 12) * output.width + (10 + 12)) * 4;
      expect(output.data[textCore]!).toBeLessThan(80);
      expect(output.data[bgSample]!).toBeGreaterThan(200);

      // Preserves intermediate grayscale values (not strictly binary 0/255)
      let intermediateCount = 0;
      for (let i = 0; i < output.data.length; i += 4) {
        const v = output.data[i]!;
        if (v > 10 && v < 245) intermediateCount++;
      }
      expect(intermediateCount).toBeGreaterThan(0);
    });

    it('inverts white-on-black covers to dark-on-light text', () => {
      const width = 80;
      const height = 80;
      // Dark cover (val ~25) with minority white text (val ~235)
      const input = makeSyntheticImageData(width, height, (x, y) => {
        const isText = y >= 34 && y <= 42 && x >= 24 && x <= 56;
        const val = isText ? 235 : 25;
        return [val, val, val, 255];
      });

      const output = prepareOcrImage(input);
      const textCore = ((38 + 12) * output.width + (40 + 12)) * 4;
      const bgSample = ((20 + 12) * output.width + (20 + 12)) * 4;

      expect(output.data[textCore]!).toBeLessThan(80);
      expect(output.data[bgSample]!).toBeGreaterThan(200);
    });

    it('does not falsely invert a light page framed by a dark desk border', () => {
      const width = 100;
      const height = 100;
      // Outer 14% is dark desk (val=15); inner page is light (val=225) with dark text (val=30)
      const input = makeSyntheticImageData(width, height, (x, y) => {
        const onDesk = x < 14 || x >= 86 || y < 14 || y >= 86;
        if (onDesk) return [15, 15, 15, 255];
        const isText = y >= 45 && y <= 55 && x >= 30 && x <= 70;
        const val = isText ? 30 : 225;
        return [val, val, val, 255];
      });

      const output = prepareOcrImage(input);
      const textCore = ((50 + 12) * output.width + (50 + 12)) * 4;
      const pageBg = ((25 + 12) * output.width + (25 + 12)) * 4;

      expect(output.data[textCore]!).toBeLessThan(80);
      expect(output.data[pageBg]!).toBeGreaterThan(200);
    });

    it('handles empty ImageData safely', () => {
      const empty = {
        data: new Uint8ClampedArray(0),
        width: 0,
        height: 0,
        colorSpace: 'srgb',
      } as ImageData;
      const output = prepareOcrImage(empty);
      expect(output.width).toBe(0);
      expect(output.height).toBe(0);
      expect(output.data.length).toBe(0);
    });
  });
});
