export interface TapUnlockOptions {
  requiredTaps?: number;
  resetWindowMs?: number;
}

export class TapUnlockTracker {
  private readonly requiredTaps: number;
  private readonly resetWindowMs: number;
  private count = 0;
  private lastTapAt = 0;

  constructor(options: TapUnlockOptions = {}) {
    this.requiredTaps = options.requiredTaps ?? 10;
    this.resetWindowMs = options.resetWindowMs ?? 2500;
  }

  registerTap(now = Date.now()): {
    count: number;
    remaining: number;
    unlocked: boolean;
  } {
    if (this.count > 0 && now - this.lastTapAt > this.resetWindowMs) {
      this.count = 0;
    }
    this.lastTapAt = now;
    this.count += 1;

    if (this.count >= this.requiredTaps) {
      this.count = 0;
      return { count: this.requiredTaps, remaining: 0, unlocked: true };
    }

    return {
      count: this.count,
      remaining: this.requiredTaps - this.count,
      unlocked: false,
    };
  }

  reset(): void {
    this.count = 0;
    this.lastTapAt = 0;
  }
}
