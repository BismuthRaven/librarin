import type { DebugLogLevel } from './debugLogger';

export interface VisionTickSample {
  step: string;
  sharpness: number;
  motion: number;
  isSteady: boolean;
  waitingForNextSubject: boolean;
  holdProgress: number;
  grabMs: number;
  evalMs: number;
  frameWidth: number;
  frameHeight: number;
}

export interface VisionTelemetrySummary {
  step: string;
  ticks: number;
  windowMs: number;
  fps: number;
  frameSize: string;
  sharpnessMin: number;
  sharpnessAvg: number;
  sharpnessMax: number;
  motionMin: number;
  motionAvg: number;
  motionMax: number;
  steadyTicks: number;
  waitingTicks: number;
  maxHoldProgress: number;
  grabMsAvg: number;
  evalMsAvg: number;
  evalMsMax: number;
}

const DEFAULT_FLUSH_INTERVAL_MS = 2000;

/**
 * Aggregates high-frequency vision loop metrics into periodic summaries so live
 * debug logs capture real sharpness/motion/latency distributions without flooding
 * the server at 11+ lines/sec.
 */
export class VisionTelemetryAggregator {
  private readonly flushIntervalMs: number;
  private readonly emit: (
    level: DebugLogLevel,
    source: string,
    message: string,
    data: VisionTelemetrySummary,
  ) => void;

  private step: string | null = null;
  private windowStartMs = 0;
  private ticks = 0;
  private frameWidth = 0;
  private frameHeight = 0;

  private sharpnessMin = Number.POSITIVE_INFINITY;
  private sharpnessMax = Number.NEGATIVE_INFINITY;
  private sharpnessSum = 0;

  private motionMin = Number.POSITIVE_INFINITY;
  private motionMax = Number.NEGATIVE_INFINITY;
  private motionSum = 0;
  private finiteMotionCount = 0;

  private steadyTicks = 0;
  private waitingTicks = 0;
  private maxHoldProgress = 0;

  private grabMsSum = 0;
  private evalMsSum = 0;
  private evalMsMax = 0;

  constructor(
    emit: (
      level: DebugLogLevel,
      source: string,
      message: string,
      data: VisionTelemetrySummary,
    ) => void,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
  ) {
    this.emit = emit;
    this.flushIntervalMs = Math.max(250, flushIntervalMs);
  }

  record(sample: VisionTickSample, nowMs = Date.now()): void {
    if (this.step !== null && this.step !== sample.step) {
      this.flush(nowMs);
    }

    if (this.ticks === 0) {
      this.step = sample.step;
      this.windowStartMs = nowMs;
    }

    this.ticks++;
    this.frameWidth = sample.frameWidth;
    this.frameHeight = sample.frameHeight;

    if (sample.sharpness < this.sharpnessMin) this.sharpnessMin = sample.sharpness;
    if (sample.sharpness > this.sharpnessMax) this.sharpnessMax = sample.sharpness;
    this.sharpnessSum += sample.sharpness;

    if (Number.isFinite(sample.motion)) {
      if (sample.motion < this.motionMin) this.motionMin = sample.motion;
      if (sample.motion > this.motionMax) this.motionMax = sample.motion;
      this.motionSum += sample.motion;
      this.finiteMotionCount++;
    }

    if (sample.isSteady) this.steadyTicks++;
    if (sample.waitingForNextSubject) this.waitingTicks++;
    if (sample.holdProgress > this.maxHoldProgress) {
      this.maxHoldProgress = sample.holdProgress;
    }

    this.grabMsSum += sample.grabMs;
    this.evalMsSum += sample.evalMs;
    if (sample.evalMs > this.evalMsMax) this.evalMsMax = sample.evalMs;

    if (nowMs - this.windowStartMs >= this.flushIntervalMs) {
      this.flush(nowMs);
    }
  }

  flush(nowMs = Date.now()): VisionTelemetrySummary | null {
    if (this.ticks === 0 || this.step === null) {
      return null;
    }

    const windowMs = Math.max(1, nowMs - this.windowStartMs);
    const summary: VisionTelemetrySummary = {
      step: this.step,
      ticks: this.ticks,
      windowMs: Math.round(windowMs),
      fps: Number(((this.ticks * 1000) / windowMs).toFixed(1)),
      frameSize: `${this.frameWidth}x${this.frameHeight}`,
      sharpnessMin: Math.round(this.sharpnessMin),
      sharpnessAvg: Math.round(this.sharpnessSum / this.ticks),
      sharpnessMax: Math.round(this.sharpnessMax),
      motionMin:
        this.finiteMotionCount > 0 ? Number(this.motionMin.toFixed(1)) : 0,
      motionAvg:
        this.finiteMotionCount > 0
          ? Number((this.motionSum / this.finiteMotionCount).toFixed(1))
          : 0,
      motionMax:
        this.finiteMotionCount > 0 ? Number(this.motionMax.toFixed(1)) : 0,
      steadyTicks: this.steadyTicks,
      waitingTicks: this.waitingTicks,
      maxHoldProgress: Number(this.maxHoldProgress.toFixed(2)),
      grabMsAvg: Number((this.grabMsSum / this.ticks).toFixed(1)),
      evalMsAvg: Number((this.evalMsSum / this.ticks).toFixed(1)),
      evalMsMax: Number(this.evalMsMax.toFixed(1)),
    };

    this.reset();
    this.emit('debug', 'vision', `Vision window (${summary.step})`, summary);
    return summary;
  }

  reset(): void {
    this.step = null;
    this.windowStartMs = 0;
    this.ticks = 0;
    this.frameWidth = 0;
    this.frameHeight = 0;
    this.sharpnessMin = Number.POSITIVE_INFINITY;
    this.sharpnessMax = Number.NEGATIVE_INFINITY;
    this.sharpnessSum = 0;
    this.motionMin = Number.POSITIVE_INFINITY;
    this.motionMax = Number.NEGATIVE_INFINITY;
    this.motionSum = 0;
    this.finiteMotionCount = 0;
    this.steadyTicks = 0;
    this.waitingTicks = 0;
    this.maxHoldProgress = 0;
    this.grabMsSum = 0;
    this.evalMsSum = 0;
    this.evalMsMax = 0;
  }
}
