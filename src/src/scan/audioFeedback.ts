export type FeedbackCue = 'barcode' | 'shutter' | 'save' | 'warning';

interface AudioContextConstructor {
  new (contextOptions?: AudioContextOptions): AudioContext;
}

function getAudioContextConstructor(): AudioContextConstructor | null {
  if (typeof window === 'undefined') return null;
  const win = window as Window & {
    webkitAudioContext?: AudioContextConstructor;
  };
  return window.AudioContext ?? win.webkitAudioContext ?? null;
}

export class AudioFeedback {
  private ctx: AudioContext | null = null;
  private enabled: boolean;

  constructor(enabled = true) {
    this.enabled = enabled;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private ensureContext(): AudioContext | null {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const Ctor = getAudioContextConstructor();
      if (!Ctor) return null;
      try {
        this.ctx = new Ctor();
      } catch {
        return null;
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    return this.ctx;
  }

  play(cue: FeedbackCue, enabledOverride?: boolean): void {
    const shouldPlay = enabledOverride ?? this.enabled;
    if (!shouldPlay) return;

    const ctx = this.ensureContext();
    if (!ctx) return;

    try {
      const now = ctx.currentTime;
      switch (cue) {
        case 'barcode': {
          this.playTone(ctx, 880, now, 0.055, 0.07, 'sine');
          this.playTone(ctx, 1318.5, now + 0.05, 0.08, 0.06, 'sine');
          break;
        }
        case 'shutter': {
          this.playTone(ctx, 520, now, 0.035, 0.06, 'triangle');
          this.playTone(ctx, 780, now + 0.025, 0.045, 0.045, 'sine');
          break;
        }
        case 'save': {
          this.playTone(ctx, 659.25, now, 0.06, 0.055, 'sine');
          this.playTone(ctx, 987.77, now + 0.055, 0.11, 0.06, 'sine');
          break;
        }
        case 'warning': {
          this.playTone(ctx, 440, now, 0.08, 0.065, 'triangle');
          this.playTone(ctx, 349.23, now + 0.09, 0.12, 0.065, 'triangle');
          break;
        }
      }
    } catch {
      // Ignore Web Audio errors when autoplay policy blocks playback.
    }
  }

  playShutter(enabledOverride?: boolean): void {
    this.play('shutter', enabledOverride);
  }

  playBarcode(enabledOverride?: boolean): void {
    this.play('barcode', enabledOverride);
  }

  playSave(enabledOverride?: boolean): void {
    this.play('save', enabledOverride);
  }

  playWarning(enabledOverride?: boolean): void {
    this.play('warning', enabledOverride);
  }

  dispose(): void {
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }

  private playTone(
    ctx: AudioContext,
    frequency: number,
    startTime: number,
    duration: number,
    peakGain: number,
    type: OscillatorType,
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(frequency, startTime);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakGain, startTime + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(startTime);
    osc.stop(startTime + duration + 0.01);
  }
}

export const audioFeedback = new AudioFeedback(true);
