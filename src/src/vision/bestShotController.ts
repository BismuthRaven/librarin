import {
  computeCreteSharpness,
  computeDHash,
  computeExposureSanity,
  computeFrameDiff,
  computeTiledLaplacianVariance,
  hammingDistance64,
  type ExposureSanity,
  type Rect,
} from './metrics';

export type CaptureLimitingReason =
  | 'waiting'
  | 'moving'
  | 'focusing'
  | 'glare'
  | 'locking'
  | 'ready';

export interface BestShotOptions {
  bufferSize?: number;
  stabilityThreshold?: number;
  sharpnessThreshold?: number;
  holdDurationMs?: number;
  /** Minimum ms to wait after a reset/capture before auto-capture can arm again. */
  cooldownMs?: number;
  /** Minimum 64-bit dHash Hamming distance vs the captured reference frame required to confirm the subject changed. */
  sceneChangeThreshold?: number;
  roi?: Rect;
}

export interface BestShotInput<TFrame = unknown> {
  frame: TFrame;
  gray: Uint8Array;
  rgba?: Uint8ClampedArray;
  width: number;
  height: number;
  timestampMs?: number;
  roi?: Rect;
}

export interface BestShotCandidate<TFrame = unknown> {
  frame: TFrame;
  sharpness: number;
  motion: number;
  frameScore: number;
  timestampMs: number;
}

export interface BestShotEvaluation<TFrame = unknown> {
  sharpness: number;
  motion: number;
  isSteady: boolean;
  steadyElapsedMs: number;
  holdProgress: number;
  /** Unified capture confidence in [0, 1] with leaky decay. */
  captureConfidence: number;
  /** Instantaneous combined frame quality score in [0, 1]. */
  frameScore: number;
  /** Normalized steadiness signal in [0, 1]. */
  steadyScore: number;
  /** Normalized tiled + Crete sharpness signal in [0, 1]. */
  sharpScore: number;
  /** Autofocus plateau signal in [0, 1] (penalized while AF is actively climbing). */
  afScore: number;
  /** Exposure / glare multiplier in [0.6, 1.0]. */
  exposureScore: number;
  /** True when specular glare is detected on glossy covers/pages. */
  hasGlare: boolean;
  /** True when ROI luminance is low enough to suggest enabling the torch. */
  isLowLight: boolean;
  /** Primary limiting factor for HUD guidance. */
  limitingReason: CaptureLimitingReason;
  triggered: boolean;
  /** True while waiting for post-capture cooldown or for the user to move/flip the book. */
  waitingForNextSubject: boolean;
  bestFrame?: BestShotCandidate<TFrame>;
}

const DEFAULT_TRIGGER_CONFIDENCE = 0.85;
const NEUTRAL_BORDER_SCORE = 0.5;

function clamp01(v: number): number {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

export class BestShotController<TFrame = unknown> {
  private bufferSize: number;
  private stabilityThreshold: number;
  private sharpnessThreshold: number;
  private holdDurationMs: number;
  private cooldownMs: number;
  private sceneChangeThreshold: number;
  private roi?: Rect;

  private ringBuffer: BestShotCandidate<TFrame>[] = [];
  private prevGray: Uint8Array | null = null;
  private prevDHash: bigint | null = null;
  private steadyStartMs: number | null = null;
  private capturedReferenceHash: bigint | null = null;
  private cooldownUntilMs = 0;

  private captureConfidence = 0;
  private steadyEma = 0;
  private recentSharpness: number[] = [];
  private lastTimestampMs: number | null = null;

  constructor(options: BestShotOptions = {}) {
    this.bufferSize = Math.max(1, options.bufferSize ?? 12);
    this.stabilityThreshold = options.stabilityThreshold ?? 14;
    this.sharpnessThreshold = options.sharpnessThreshold ?? 120;
    this.holdDurationMs = Math.max(0, options.holdDurationMs ?? 350);
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 0);
    this.sceneChangeThreshold = Math.max(
      0,
      options.sceneChangeThreshold ?? 10,
    );
    this.roi = options.roi;
  }

  updateOptions(options: Partial<BestShotOptions>): void {
    if (options.bufferSize !== undefined) {
      this.bufferSize = Math.max(1, options.bufferSize);
      while (this.ringBuffer.length > this.bufferSize) {
        this.ringBuffer.shift();
      }
    }
    if (options.stabilityThreshold !== undefined) {
      this.stabilityThreshold = options.stabilityThreshold;
    }
    if (options.sharpnessThreshold !== undefined) {
      this.sharpnessThreshold = options.sharpnessThreshold;
    }
    if (options.holdDurationMs !== undefined) {
      this.holdDurationMs = Math.max(0, options.holdDurationMs);
    }
    if (options.cooldownMs !== undefined) {
      this.cooldownMs = Math.max(0, options.cooldownMs);
    }
    if (options.sceneChangeThreshold !== undefined) {
      this.sceneChangeThreshold = Math.max(0, options.sceneChangeThreshold);
    }
    if ('roi' in options) {
      this.roi = options.roi;
    }
  }

  getBufferLength(): number {
    return this.ringBuffer.length;
  }

  reset(options?: {
    cooldownMs?: number;
    requireSceneChange?: boolean;
    nowMs?: number;
  }): void {
    const candidateHash = this.prevDHash ?? this.capturedReferenceHash;
    const referenceHash =
      options?.requireSceneChange && candidateHash !== null
        ? candidateHash
        : null;

    this.ringBuffer = [];
    this.prevGray = null;
    this.prevDHash = null;
    this.steadyStartMs = null;
    this.capturedReferenceHash = referenceHash;
    this.captureConfidence = 0;
    this.steadyEma = 0;
    this.recentSharpness = [];
    this.lastTimestampMs = null;

    const effectiveCooldown = options?.cooldownMs ?? 0;
    if (effectiveCooldown > 0) {
      this.cooldownUntilMs = (options?.nowMs ?? Date.now()) + effectiveCooldown;
    } else {
      this.cooldownUntilMs = 0;
    }
  }

  private computeSteadinessSignal(motion: number): number {
    if (!Number.isFinite(motion)) return 0;
    // Full credit below ~35% of stabilityThreshold; ramps smoothly to 0 at ~2.2x stabilityThreshold
    const low = Math.max(2, this.stabilityThreshold * 0.35);
    const high = Math.max(low + 6, this.stabilityThreshold * 2.2);
    if (motion <= low) return 1;
    if (motion >= high) return 0;
    return 1 - (motion - low) / (high - low);
  }

  private computeSharpnessSignal(
    tiledLaplacian: number,
    creteSharpness: number,
  ): number {
    if (tiledLaplacian <= 0) return 0;
    const thresh = Math.max(1, this.sharpnessThreshold);
    const lapNorm = clamp01(tiledLaplacian / thresh);
    // Combine tiled Laplacian with Crete perceptual sharpness so minimalist covers
    // still score well when edges are crisp, while soft blurred pages are penalized.
    return clamp01(0.75 * lapNorm + 0.25 * creteSharpness);
  }

  private computeAfPlateauSignal(currentSharpness: number): number {
    if (this.recentSharpness.length < 2) {
      return 0.7;
    }
    const prev = this.recentSharpness[this.recentSharpness.length - 1]!;
    const earlier =
      this.recentSharpness[Math.max(0, this.recentSharpness.length - 3)]!;
    const baseline = Math.max(1, earlier, prev);
    const climbRatio = (currentSharpness - earlier) / baseline;

    // If sharpness is still climbing steeply (>25% over the last 2-3 frames), AF is still hunting
    if (climbRatio > 0.25) {
      return 0.3;
    }
    if (climbRatio > 0.12) {
      return 0.65;
    }
    return 1.0;
  }

  pushFrame(input: BestShotInput<TFrame>): BestShotEvaluation<TFrame> {
    const timestampMs = input.timestampMs ?? Date.now();
    const effectiveRoi = input.roi ?? this.roi;
    const sharpness = computeTiledLaplacianVariance(
      input.gray,
      input.width,
      input.height,
      effectiveRoi,
    );
    const creteSharpness = computeCreteSharpness(
      input.gray,
      input.width,
      input.height,
      effectiveRoi,
    );
    const exposure: ExposureSanity = input.rgba
      ? computeExposureSanity(
          input.rgba,
          input.width,
          input.height,
          effectiveRoi,
        )
      : {
          glareRatio: 0,
          meanLuminance: 128,
          hasGlare: false,
          isLowLight: false,
          multiplier: 1,
        };
    const frameHash = computeDHash(
      input.gray,
      input.width,
      input.height,
      effectiveRoi,
    );

    let motion = 0;
    if (this.prevGray !== null) {
      if (this.prevGray.length !== input.gray.length) {
        motion = Number.POSITIVE_INFINITY;
      } else {
        motion = computeFrameDiff(
          this.prevGray,
          input.gray,
          effectiveRoi,
          input.width,
        );
      }
    }

    this.prevGray = new Uint8Array(input.gray);
    this.prevDHash = frameHash;

    // Gate auto-capture until cooldown expires AND the subject has moved/changed from the previous capture
    if (this.capturedReferenceHash !== null) {
      const hashDist = hammingDistance64(this.capturedReferenceHash, frameHash);
      if (hashDist >= this.sceneChangeThreshold) {
        this.capturedReferenceHash = null;
      }
    }

    const inCooldown = timestampMs < this.cooldownUntilMs;
    if (inCooldown || this.capturedReferenceHash !== null) {
      this.steadyStartMs = null;
      this.ringBuffer = [];
      this.captureConfidence = 0;
      this.steadyEma = 0;
      this.recentSharpness = [];
      this.lastTimestampMs = timestampMs;
      return {
        sharpness,
        motion,
        isSteady: false,
        steadyElapsedMs: 0,
        holdProgress: 0,
        captureConfidence: 0,
        frameScore: 0,
        steadyScore: 0,
        sharpScore: 0,
        afScore: 0,
        exposureScore: exposure.multiplier,
        hasGlare: exposure.hasGlare,
        isLowLight: exposure.isLowLight,
        limitingReason: 'waiting',
        triggered: false,
        waitingForNextSubject: true,
      };
    }

    const rawSteady = this.computeSteadinessSignal(motion);
    // Short EMA on steadiness so a single micro-tremor dips slightly instead of wiping progress
    this.steadyEma =
      this.lastTimestampMs === null
        ? rawSteady
        : 0.65 * rawSteady + 0.35 * this.steadyEma;
    const steadyScore = clamp01(this.steadyEma);

    const sharpScore = this.computeSharpnessSignal(sharpness, creteSharpness);
    const afScore = this.computeAfPlateauSignal(sharpness);

    this.recentSharpness.push(sharpness);
    if (this.recentSharpness.length > 5) {
      this.recentSharpness.shift();
    }

    // Core weights normalized so neutral border (0.5) still allows reaching 0.925 when sharp+steady+settled
    const coreScore =
      0.35 * steadyScore +
      0.35 * sharpScore +
      0.15 * afScore +
      0.15 * NEUTRAL_BORDER_SCORE;
    // Scale so full steady+sharp+AF without border lock can reach ~1.0
    const normalizedBase = clamp01(coreScore / 0.925);
    const frameScore = clamp01(normalizedBase * exposure.multiplier);

    const dtMs =
      this.lastTimestampMs === null
        ? 140
        : Math.max(16, Math.min(500, timestampMs - this.lastTimestampMs));
    this.lastTimestampMs = timestampMs;

    // Asymmetric leaky integrator: rises in ~holdDurationMs when frameScore is high,
    // decays gently on transient micro-tremors, and drops quickly on large camera swings.
    const riseTauMs = Math.max(150, this.holdDurationMs * 0.6);
    const decayTauMs =
      steadyScore < 0.25 ? 110 : Math.max(260, riseTauMs * 1.5);
    const alpha =
      frameScore >= this.captureConfidence
        ? 1 - Math.exp(-dtMs / riseTauMs)
        : 1 - Math.exp(-dtMs / decayTauMs);

    // Mild boost when frameScore is very high (>0.9) so genuinely sharp steady shots lock cleanly
    const effectiveAlpha =
      frameScore >= 0.9 && frameScore > this.captureConfidence
        ? Math.min(0.82, alpha * 1.25)
        : alpha;

    this.captureConfidence = clamp01(
      this.captureConfidence + (frameScore - this.captureConfidence) * effectiveAlpha,
    );

    const candidate: BestShotCandidate<TFrame> = {
      frame: input.frame,
      sharpness,
      motion,
      frameScore,
      timestampMs,
    };

    this.ringBuffer.push(candidate);
    if (this.ringBuffer.length > this.bufferSize) {
      this.ringBuffer.shift();
    }

    const isSteady = steadyScore >= 0.55;
    if (isSteady) {
      if (this.steadyStartMs === null) {
        this.steadyStartMs = timestampMs;
      }
    } else if (steadyScore < 0.25) {
      this.steadyStartMs = null;
    }

    const steadyElapsedMs =
      this.steadyStartMs !== null
        ? Math.max(0, timestampMs - this.steadyStartMs)
        : 0;

    // Hold progress mirrors confidence progression toward trigger threshold
    const holdProgress = clamp01(
      this.captureConfidence / DEFAULT_TRIGGER_CONFIDENCE,
    );

    let limitingReason: CaptureLimitingReason = 'locking';
    if (this.captureConfidence >= DEFAULT_TRIGGER_CONFIDENCE && steadyScore >= 0.55) {
      limitingReason = 'ready';
    } else if (exposure.hasGlare && exposure.multiplier < 0.85) {
      limitingReason = 'glare';
    } else if (steadyScore < 0.55) {
      limitingReason = 'moving';
    } else if (sharpScore < 0.65 || afScore < 0.6) {
      limitingReason = 'focusing';
    }

    const canTrigger =
      this.captureConfidence >= DEFAULT_TRIGGER_CONFIDENCE &&
      steadyScore >= 0.6 &&
      sharpness >= this.sharpnessThreshold &&
      sharpScore >= 0.72 &&
      afScore >= 0.65;

    if (canTrigger) {
      let bestCandidate = candidate;
      for (const item of this.ringBuffer) {
        if (this.steadyStartMs !== null && item.timestampMs < this.steadyStartMs) {
          continue;
        }
        // Within the steady window, pick the frame with the highest optical sharpness
        // as long as its motion was steady (frameScore >= 0.65).
        if (
          item.frameScore >= 0.65 &&
          (item.sharpness > bestCandidate.sharpness ||
            (item.sharpness === bestCandidate.sharpness &&
              item.frameScore > bestCandidate.frameScore))
        ) {
          bestCandidate = item;
        }
      }

      const finalConfidence = this.captureConfidence;
      this.reset({
        cooldownMs: this.cooldownMs,
        requireSceneChange: this.cooldownMs > 0,
        nowMs: timestampMs,
      });

      return {
        sharpness,
        motion,
        isSteady: true,
        steadyElapsedMs,
        holdProgress: 1,
        captureConfidence: finalConfidence,
        frameScore,
        steadyScore,
        sharpScore,
        afScore,
        exposureScore: exposure.multiplier,
        hasGlare: exposure.hasGlare,
        isLowLight: exposure.isLowLight,
        limitingReason: 'ready',
        triggered: true,
        waitingForNextSubject: false,
        bestFrame: bestCandidate,
      };
    }

    return {
      sharpness,
      motion,
      isSteady,
      steadyElapsedMs,
      holdProgress,
      captureConfidence: this.captureConfidence,
      frameScore,
      steadyScore,
      sharpScore,
      afScore,
      exposureScore: exposure.multiplier,
      hasGlare: exposure.hasGlare,
      isLowLight: exposure.isLowLight,
      limitingReason,
      triggered: false,
      waitingForNextSubject: false,
    };
  }
}
