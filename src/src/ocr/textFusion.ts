import type { OcrLineResult, OcrRecognitionResult } from './ocrService';

export interface WordToken {
  text: string;
  confidence: number;
  lineIndex: number;
}

const MIN_INSERTION_CONFIDENCE = 45;
const GAP_PENALTY = -2;

function normalizeToken(word: string): string {
  return word.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
}

function isAlnumPlausible(word: string): boolean {
  return /[a-z0-9]/i.test(word);
}

/** Bounded Levenshtein distance for short word similarity scoring. */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Int32Array(n + 1);
  let curr = new Int32Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n]!;
}

function pairScore(a: WordToken, b: WordToken): number {
  const na = normalizeToken(a.text);
  const nb = normalizeToken(b.text);
  if (!na && !nb) return 1;
  if (na === nb) return 4;
  const maxLen = Math.max(na.length, nb.length);
  if (maxLen > 0) {
    const dist = editDistance(na, nb);
    if (dist <= 1 || dist / maxLen <= 0.35) {
      return 2;
    }
  }
  return -1;
}

function tokenizeResult(result: OcrRecognitionResult): WordToken[] {
  const tokens: WordToken[] = [];
  if (result.lines.length > 0) {
    result.lines.forEach((line, lineIndex) => {
      const words = line.text.trim().split(/\s+/).filter(Boolean);
      for (const word of words) {
        tokens.push({
          text: word,
          confidence: line.confidence,
          lineIndex,
        });
      }
    });
    return tokens;
  }

  const rawLines = result.text.split(/\r?\n/);
  rawLines.forEach((line, lineIndex) => {
    const words = line.trim().split(/\s+/).filter(Boolean);
    for (const word of words) {
      tokens.push({
        text: word,
        confidence: result.confidence,
        lineIndex,
      });
    }
  });
  return tokens;
}

function chooseBetterToken(a: WordToken, b: WordToken): WordToken {
  if (Math.abs(a.confidence - b.confidence) > 1e-6) {
    return a.confidence > b.confidence ? a : b;
  }
  const aValid = isAlnumPlausible(a.text);
  const bValid = isAlnumPlausible(b.text);
  if (aValid !== bValid) {
    return aValid ? a : b;
  }
  return a.text.length >= b.text.length ? a : b;
}

/**
 * Aligns two OCR recognition results at word level using Needleman-Wunsch
 * and merges them by choosing higher-confidence tokens at each position.
 */
export function fuseOcrResults(
  shotA: OcrRecognitionResult,
  shotB: OcrRecognitionResult,
): OcrRecognitionResult {
  const tokensA = tokenizeResult(shotA);
  const tokensB = tokenizeResult(shotB);

  if (tokensA.length === 0 && tokensB.length === 0) {
    return { text: '', confidence: 0, lines: [] };
  }
  if (tokensA.length === 0) {
    return {
      text: shotB.text,
      confidence: shotB.confidence,
      lines: [...shotB.lines],
    };
  }
  if (tokensB.length === 0) {
    return {
      text: shotA.text,
      confidence: shotA.confidence,
      lines: [...shotA.lines],
    };
  }

  const m = tokensA.length;
  const n = tokensB.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  // 0 = diag, 1 = up (gap in B), 2 = left (gap in A)
  const trace = new Uint8Array((m + 1) * cols);

  for (let i = 1; i <= m; i++) {
    dp[i * cols] = i * GAP_PENALTY;
    trace[i * cols] = 1;
  }
  for (let j = 1; j <= n; j++) {
    dp[j] = j * GAP_PENALTY;
    trace[j] = 2;
  }

  for (let i = 1; i <= m; i++) {
    const tokA = tokensA[i - 1]!;
    const row = i * cols;
    const prevRow = (i - 1) * cols;
    for (let j = 1; j <= n; j++) {
      const tokB = tokensB[j - 1]!;
      const diag = dp[prevRow + (j - 1)]! + pairScore(tokA, tokB);
      const up = dp[prevRow + j]! + GAP_PENALTY;
      const left = dp[row + (j - 1)]! + GAP_PENALTY;

      if (diag >= up && diag >= left) {
        dp[row + j] = diag;
        trace[row + j] = 0;
      } else if (up >= left) {
        dp[row + j] = up;
        trace[row + j] = 1;
      } else {
        dp[row + j] = left;
        trace[row + j] = 2;
      }
    }
  }

  const mergedReversed: WordToken[] = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const dir = trace[i * cols + j]!;
    if (i > 0 && j > 0 && dir === 0) {
      mergedReversed.push(chooseBetterToken(tokensA[i - 1]!, tokensB[j - 1]!));
      i -= 1;
      j -= 1;
    } else if (i > 0 && (j === 0 || dir === 1)) {
      const tok = tokensA[i - 1]!;
      if (tok.confidence >= MIN_INSERTION_CONFIDENCE) {
        mergedReversed.push(tok);
      }
      i -= 1;
    } else {
      const tok = tokensB[j - 1]!;
      if (tok.confidence >= MIN_INSERTION_CONFIDENCE) {
        mergedReversed.push(tok);
      }
      j -= 1;
    }
  }

  const merged = mergedReversed.reverse();
  if (merged.length === 0) {
    // Fallback to higher overall confidence shot if everything was below threshold
    return shotA.confidence >= shotB.confidence
      ? { text: shotA.text, confidence: shotA.confidence, lines: [...shotA.lines] }
      : { text: shotB.text, confidence: shotB.confidence, lines: [...shotB.lines] };
  }

  // Group reconstructed tokens by source line breaks so paragraph lines stay readable
  const lineGroups: WordToken[][] = [];
  let currentGroup: WordToken[] = [];
  let lastLineIdx = merged[0]!.lineIndex;

  for (const tok of merged) {
    if (tok.lineIndex !== lastLineIdx && currentGroup.length > 0) {
      lineGroups.push(currentGroup);
      currentGroup = [];
    }
    currentGroup.push(tok);
    lastLineIdx = tok.lineIndex;
  }
  if (currentGroup.length > 0) {
    lineGroups.push(currentGroup);
  }

  const lines: OcrLineResult[] = lineGroups.map((group) => {
    const text = group.map((t) => t.text).join(' ');
    const conf =
      group.reduce((acc, t) => acc + t.confidence, 0) / group.length;
    return {
      text,
      confidence: Math.round(conf * 10) / 10,
      box: [0, 0, 0, 0],
    };
  });

  const meanConfidence =
    merged.reduce((acc, t) => acc + t.confidence, 0) / merged.length;

  return {
    text: lines.map((l) => l.text).join('\n'),
    confidence: Math.round(meanConfidence * 10) / 10,
    lines,
  };
}
