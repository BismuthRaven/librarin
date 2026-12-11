import { describe, expect, it } from 'vitest';
import { fuseOcrResults } from '../textFusion';
import type { OcrRecognitionResult } from '../ocrService';

function makeResult(
  lines: Array<{ text: string; confidence: number }>,
): OcrRecognitionResult {
  const mapped = lines.map((l) => ({
    text: l.text,
    confidence: l.confidence,
    box: [0, 0, 100, 20] as [number, number, number, number],
  }));
  const mean =
    mapped.length > 0
      ? mapped.reduce((acc, l) => acc + l.confidence, 0) / mapped.length
      : 0;
  return {
    text: mapped.map((l) => l.text).join('\n'),
    confidence: Math.round(mean * 10) / 10,
    lines: mapped,
  };
}

describe('fuseOcrResults', () => {
  it('recovers clean paragraph when Shot 1 has glare on first half and Shot 2 on second half', () => {
    const shot1 = makeResult([
      { text: 'Th3 qu1ck br0wn fox', confidence: 38 },
      { text: 'jumps over the lazy dog', confidence: 94 },
    ]);
    const shot2 = makeResult([
      { text: 'The quick brown fox', confidence: 96 },
      { text: 'jurnps ov3r th3 1azy d0g', confidence: 41 },
    ]);

    const fused = fuseOcrResults(shot1, shot2);
    expect(fused.text.replace(/\s+/g, ' ')).toBe(
      'The quick brown fox jumps over the lazy dog',
    );
    expect(fused.confidence).toBeGreaterThan(90);
  });

  it('recovers a phrase completely dropped by clipped white glare in Shot 1', () => {
    const shot1 = makeResult([
      { text: 'Published by Penguin Books', confidence: 92 },
      { text: 'London 1989', confidence: 90 },
    ]);
    const shot2 = makeResult([
      { text: 'Published by Penguin Books', confidence: 91 },
      { text: 'ISBN 978-0-14-012345-6', confidence: 95 },
      { text: 'London 1989', confidence: 88 },
    ]);

    const fused = fuseOcrResults(shot1, shot2);
    expect(fused.text).toContain('ISBN 978-0-14-012345-6');
    expect(fused.text).toContain('Published by Penguin Books');
    expect(fused.text).toContain('London 1989');
  });

  it('returns identical text without duplication when both shots match', () => {
    const shot1 = makeResult([
      { text: 'A History of the World', confidence: 95 },
    ]);
    const shot2 = makeResult([
      { text: 'A History of the World', confidence: 93 },
    ]);

    const fused = fuseOcrResults(shot1, shot2);
    expect(fused.text).toBe('A History of the World');
    expect(fused.confidence).toBe(95);
  });

  it('handles empty or single-shot inputs cleanly', () => {
    const empty: OcrRecognitionResult = { text: '', confidence: 0, lines: [] };
    const clean = makeResult([{ text: 'Clean text', confidence: 91 }]);

    expect(fuseOcrResults(empty, clean).text).toBe('Clean text');
    expect(fuseOcrResults(clean, empty).text).toBe('Clean text');
    expect(fuseOcrResults(empty, empty)).toEqual({
      text: '',
      confidence: 0,
      lines: [],
    });
  });
});
