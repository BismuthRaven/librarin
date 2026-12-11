export interface TextBox {
  x: number;
  y: number;
  width: number;
  height: number;
  score: number;
}

export interface CtcDecodeResult {
  text: string;
  /** Confidence in [0, 100]. */
  confidence: number;
}

/**
 * Parses a PaddleOCR dictionary file (one character per line) into the
 * 1-based lookup table used by CTC decoding (index 0 is CTC blank,
 * final index is space ' ').
 */
export function parseOcrDictionary(rawText: string): string[] {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
  // Trim trailing empty line added by newline-terminated files, preserving internal chars
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return ['', ...lines, ' '];
}

/**
 * Greedy CTC decoder for PaddleOCR recognition logits/probabilities shaped
 * [seqLen, numClasses]. Index 0 is the CTC blank token.
 */
export function decodeCtcGreedy(
  data: ArrayLike<number>,
  seqLen: number,
  numClasses: number,
  dict: readonly string[],
): CtcDecodeResult {
  if (seqLen <= 0 || numClasses <= 0) {
    return { text: '', confidence: 0 };
  }

  let prevIndex = 0;
  let text = '';
  let probSum = 0;
  let probCount = 0;

  for (let t = 0; t < seqLen; t++) {
    const offset = t * numClasses;
    let bestIdx = 0;
    let bestVal = data[offset] ?? -Infinity;

    for (let c = 1; c < numClasses; c++) {
      const val = data[offset + c]!;
      if (val > bestVal) {
        bestVal = val;
        bestIdx = c;
      }
    }

    if (bestIdx !== 0 && bestIdx !== prevIndex) {
      const ch = dict[bestIdx];
      if (ch !== undefined && ch !== '') {
        text += ch;
        // Clamp probability to [0, 1] in case model outputs raw probabilities
        const p = bestVal < 0 ? 0 : bestVal > 1 ? 1 : bestVal;
        probSum += p;
        probCount += 1;
      }
    }

    prevIndex = bestIdx;
  }

  const trimmed = text.trim();
  if (!trimmed || probCount === 0) {
    return { text: '', confidence: 0 };
  }

  return {
    text: trimmed,
    confidence: Math.round((probSum / probCount) * 1000) / 10,
  };
}

/**
 * Extracts axis-aligned text bounding boxes from a DBNet++ probability map
 * using 4-connected component labeling + DBNet unclip expansion.
 */
export function extractDbNetBoxes(
  probMap: ArrayLike<number>,
  mapWidth: number,
  mapHeight: number,
  options: {
    binThreshold?: number;
    boxThreshold?: number;
    minArea?: number;
    unclipRatio?: number;
    scaleX?: number;
    scaleY?: number;
    maxWidth?: number;
    maxHeight?: number;
  } = {},
): TextBox[] {
  const binThreshold = options.binThreshold ?? 0.3;
  const boxThreshold = options.boxThreshold ?? 0.5;
  const minArea = options.minArea ?? 16;
  const unclipRatio = options.unclipRatio ?? 1.5;
  const scaleX = options.scaleX ?? 1;
  const scaleY = options.scaleY ?? 1;
  const maxWidth = options.maxWidth ?? Math.round(mapWidth * scaleX);
  const maxHeight = options.maxHeight ?? Math.round(mapHeight * scaleY);

  const total = mapWidth * mapHeight;
  if (total <= 0) return [];

  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const boxes: TextBox[] = [];

  for (let start = 0; start < total; start++) {
    if (visited[start] || (probMap[start] ?? 0) < binThreshold) continue;

    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;
    visited[start] = 1;

    let minX = mapWidth;
    let maxX = 0;
    let minY = mapHeight;
    let maxY = 0;
    let area = 0;
    let scoreSum = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++]!;
      const y = (idx / mapWidth) | 0;
      const x = idx - y * mapWidth;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      area += 1;
      scoreSum += probMap[idx] ?? 0;

      if (x > 0) {
        const left = idx - 1;
        if (!visited[left] && (probMap[left] ?? 0) >= binThreshold) {
          visited[left] = 1;
          queue[qTail++] = left;
        }
      }
      if (x + 1 < mapWidth) {
        const right = idx + 1;
        if (!visited[right] && (probMap[right] ?? 0) >= binThreshold) {
          visited[right] = 1;
          queue[qTail++] = right;
        }
      }
      if (y > 0) {
        const up = idx - mapWidth;
        if (!visited[up] && (probMap[up] ?? 0) >= binThreshold) {
          visited[up] = 1;
          queue[qTail++] = up;
        }
      }
      if (y + 1 < mapHeight) {
        const down = idx + mapWidth;
        if (!visited[down] && (probMap[down] ?? 0) >= binThreshold) {
          visited[down] = 1;
          queue[qTail++] = down;
        }
      }
    }

    if (area < minArea) continue;
    const meanScore = scoreSum / area;
    if (meanScore < boxThreshold) continue;

    const rawW = maxX - minX + 1;
    const rawH = maxY - minY + 1;
    // DBNet unclip distance: d = (area * unclipRatio) / perimeter
    const perimeter = 2 * (rawW + rawH);
    const expand = perimeter > 0 ? (rawW * rawH * unclipRatio) / perimeter : 0;
    // Expand slightly more horizontally than vertically to avoid clipping ascenders/edges
    const padX = Math.max(2, expand * 0.45);
    const padY = Math.max(2, expand * 0.35);

    const x0 = Math.max(0, Math.floor((minX - padX) * scaleX));
    const y0 = Math.max(0, Math.floor((minY - padY) * scaleY));
    const x1 = Math.min(maxWidth, Math.ceil((maxX + 1 + padX) * scaleX));
    const y1 = Math.min(maxHeight, Math.ceil((maxY + 1 + padY) * scaleY));

    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 4 || h < 4) continue;

    boxes.push({
      x: x0,
      y: y0,
      width: w,
      height: h,
      score: meanScore,
    });
  }

  return sortBoxesReadingOrder(boxes);
}

/**
 * Sorts text boxes in natural reading order: top-to-bottom by line band,
 * left-to-right within the same visual line.
 */
export function sortBoxesReadingOrder(boxes: readonly TextBox[]): TextBox[] {
  if (boxes.length <= 1) return [...boxes];

  const sortedByY = [...boxes].sort((a, b) => {
    const aMid = a.y + a.height * 0.5;
    const bMid = b.y + b.height * 0.5;
    if (aMid !== bMid) return aMid - bMid;
    return a.x - b.x;
  });

  const lines: TextBox[][] = [];
  for (const box of sortedByY) {
    const boxMidY = box.y + box.height * 0.5;
    let placed = false;

    for (const line of lines) {
      const ref = line[0]!;
      const refMidY = ref.y + ref.height * 0.5;
      const tolerance = Math.max(ref.height, box.height) * 0.5;
      if (Math.abs(boxMidY - refMidY) <= tolerance) {
        line.push(box);
        placed = true;
        break;
      }
    }

    if (!placed) {
      lines.push([box]);
    }
  }

  const ordered: TextBox[] = [];
  for (const line of lines) {
    line.sort((a, b) => a.x - b.x);
    ordered.push(...line);
  }
  return ordered;
}
