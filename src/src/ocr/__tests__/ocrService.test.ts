import { describe, expect, it, vi } from 'vitest';
import {
  decodeCtcGreedy,
  extractDbNetBoxes,
  parseOcrDictionary,
  sortBoxesReadingOrder,
} from '../ocrPostProcess';
import { OcrService, type OcrWorkerLike } from '../ocrService';
import type { OcrWorkerRequest, OcrWorkerResponse } from '../../workers/ocr.worker';

function makeDummyImageData(width = 8, height = 8): ImageData {
  return {
    data: new Uint8ClampedArray(width * height * 4),
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

describe('ocrPostProcess', () => {
  it('parses dictionary with index 0 blank and trailing space', () => {
    const dict = parseOcrDictionary('A\nB\nC\n');
    expect(dict).toEqual(['', 'A', 'B', 'C', ' ']);
  });

  it('decodes CTC sequences by collapsing repeated indices and removing blanks', () => {
    const dict = parseOcrDictionary('A\nB\nC');
    // numClasses = 5: 0=blank, 1=A, 2=B, 3=C, 4=' '
    // Sequence: A, A (collapsed), blank, A (kept), B, blank, C
    const steps: Array<[number, number]> = [
      [1, 0.9],
      [1, 0.85],
      [0, 0.95],
      [1, 0.8],
      [2, 0.7],
      [0, 0.9],
      [3, 1.0],
    ];
    const numClasses = 5;
    const logits = new Float32Array(steps.length * numClasses);
    steps.forEach(([cls, prob], t) => {
      logits[t * numClasses + cls] = prob;
    });

    const decoded = decodeCtcGreedy(logits, steps.length, numClasses, dict);
    expect(decoded.text).toBe('AABC');
    // Mean of [0.9, 0.8, 0.7, 1.0] = 0.85 -> 85.0
    expect(decoded.confidence).toBeCloseTo(85, 1);
  });

  it('sorts boxes in top-to-bottom, left-to-right reading order', () => {
    const ordered = sortBoxesReadingOrder([
      { x: 120, y: 52, width: 80, height: 20, score: 0.9 },
      { x: 10, y: 50, width: 90, height: 20, score: 0.9 },
      { x: 140, y: 12, width: 60, height: 20, score: 0.9 },
      { x: 15, y: 10, width: 100, height: 20, score: 0.9 },
    ]);

    expect(ordered.map((b) => `${b.x},${b.y}`)).toEqual([
      '15,10',
      '140,12',
      '10,50',
      '120,52',
    ]);
  });

  it('extracts bounding boxes from DBNet probability maps', () => {
    const w = 64;
    const h = 64;
    const map = new Float32Array(w * h);
    // Draw a high-probability text region at [10..30, 12..18]
    for (let y = 12; y <= 18; y++) {
      for (let x = 10; x <= 30; x++) {
        map[y * w + x] = 0.85;
      }
    }

    const boxes = extractDbNetBoxes(map, w, h, { scaleX: 2, scaleY: 2 });
    expect(boxes).toHaveLength(1);
    const box = boxes[0]!;
    expect(box.x).toBeLessThanOrEqual(20);
    expect(box.y).toBeLessThanOrEqual(24);
    expect(box.width).toBeGreaterThanOrEqual(40);
    expect(box.height).toBeGreaterThanOrEqual(14);
  });
});

describe('OcrService', () => {
  function createMockWorker(
    handler: (req: OcrWorkerRequest, respond: (res: OcrWorkerResponse) => void) => void,
  ): OcrWorkerLike & { terminate: ReturnType<typeof vi.fn> } {
    const worker: OcrWorkerLike & { terminate: ReturnType<typeof vi.fn> } = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage(req: OcrWorkerRequest) {
        handler(req, (res) => {
          worker.onmessage?.({ data: res } as MessageEvent<OcrWorkerResponse>);
        });
      },
    };
    return worker;
  }

  it('serializes queued jobs and passes structured lines through', async () => {
    const order: number[] = [];
    const worker = createMockWorker((req, respond) => {
      if (req.type === 'recognize') {
        order.push(req.id);
        setTimeout(() => {
          respond({
            id: req.id,
            type: 'recognizeResult',
            text: `Line ${req.id}`,
            confidence: 92.5,
            lines: [
              { text: `Line ${req.id}`, confidence: 92.5, box: [0, 0, 10, 10] },
            ],
          });
        }, 5);
      }
    });

    const svc = new OcrService({ createWorkerFn: () => worker });
    const p1 = svc.recognizeText(makeDummyImageData());
    const p2 = svc.recognizeText(makeDummyImageData());
    expect(svc.getPendingCount()).toBe(2);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(order).toEqual([1, 2]);
    expect(r1.text).toBe('Line 1');
    expect(r1.lines).toEqual([
      { text: 'Line 1', confidence: 92.5, box: [0, 0, 10, 10] },
    ]);
    expect(r2.text).toBe('Line 2');
    expect(svc.getPendingCount()).toBe(0);

    await svc.dispose();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
    await expect(svc.recognizeText(makeDummyImageData())).rejects.toThrow(
      'disposed',
    );
  });

  it('recovers queue after a worker error response', async () => {
    let calls = 0;
    const worker = createMockWorker((req, respond) => {
      calls += 1;
      if (calls === 1) {
        respond({ id: req.id, type: 'error', message: 'boom' });
      } else {
        respond({
          id: req.id,
          type: 'recognizeResult',
          text: 'Recovered',
          confidence: 88,
          lines: [{ text: 'Recovered', confidence: 88, box: [1, 2, 3, 4] }],
        });
      }
    });

    const svc = new OcrService({ createWorkerFn: () => worker });
    await expect(svc.recognizeText(makeDummyImageData())).rejects.toThrow('boom');

    const ok = await svc.recognizeText(makeDummyImageData());
    expect(ok.text).toBe('Recovered');
    expect(ok.confidence).toBe(88);
    await svc.dispose();
  });
});
