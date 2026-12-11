export interface ImuGuidance {
  tiltDeg: number;
  isLevel: boolean;
  angularSpeed: number;
  isSteady: boolean;
  /** Normalized horizontal bubble offset in [-1, 1] (gamma / maxTilt). */
  offsetX: number;
  /** Normalized vertical bubble offset in [-1, 1] (beta / maxTilt). */
  offsetY: number;
}

export interface ImuSnapshot extends ImuGuidance {
  available: boolean;
  hasOrientationData: boolean;
  hasMotionData: boolean;
  needsPermission: boolean;
}

export const IMU_LEVEL_THRESHOLD_DEG = 4.0;
export const IMU_STEADY_THRESHOLD_RAD_S = 0.05;
const MAX_DISPLAY_TILT_DEG = 20.0;

function clampUnit(v: number): number {
  if (v <= -1) return -1;
  if (v >= 1) return 1;
  return v;
}

function finiteOrZero(v: number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * Evaluates orientation (flat tabletop target: beta ≈ 0°, gamma ≈ 0°) and
 * gyroscope angular velocity for live tilt alignment and tremor-trough gating.
 */
export function evaluateImu(
  betaDeg: number,
  gammaDeg: number,
  rotAlphaDegPerSec: number,
  rotBetaDegPerSec: number,
  rotGammaDegPerSec: number,
): ImuGuidance {
  const beta = finiteOrZero(betaDeg);
  const gamma = finiteOrZero(gammaDeg);
  const rA = finiteOrZero(rotAlphaDegPerSec);
  const rB = finiteOrZero(rotBetaDegPerSec);
  const rG = finiteOrZero(rotGammaDegPerSec);

  const tiltDeg = Math.hypot(beta, gamma);
  const angularSpeed = (Math.hypot(rA, rB, rG) * Math.PI) / 180;

  return {
    tiltDeg,
    isLevel: tiltDeg <= IMU_LEVEL_THRESHOLD_DEG,
    angularSpeed,
    isSteady: angularSpeed < IMU_STEADY_THRESHOLD_RAD_S,
    offsetX: clampUnit(gamma / MAX_DISPLAY_TILT_DEG),
    offsetY: clampUnit(beta / MAX_DISPLAY_TILT_DEG),
  };
}

export const INITIAL_IMU_SNAPSHOT: ImuSnapshot = {
  available: false,
  hasOrientationData: false,
  hasMotionData: false,
  needsPermission: false,
  tiltDeg: 0,
  isLevel: true,
  angularSpeed: 0,
  isSteady: true,
  offsetX: 0,
  offsetY: 0,
};

interface IosPermissionEventCtor {
  requestPermission?: () => Promise<'granted' | 'denied'>;
}

export function requiresIosSensorPermission(): boolean {
  if (typeof window === 'undefined') return false;
  const orient = (
    window as unknown as { DeviceOrientationEvent?: IosPermissionEventCtor }
  ).DeviceOrientationEvent;
  const motion = (
    window as unknown as { DeviceMotionEvent?: IosPermissionEventCtor }
  ).DeviceMotionEvent;
  return (
    typeof orient?.requestPermission === 'function' ||
    typeof motion?.requestPermission === 'function'
  );
}

export async function requestImuPermission(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const orient = (
    window as unknown as { DeviceOrientationEvent?: IosPermissionEventCtor }
  ).DeviceOrientationEvent;
  const motion = (
    window as unknown as { DeviceMotionEvent?: IosPermissionEventCtor }
  ).DeviceMotionEvent;

  try {
    const results: Array<'granted' | 'denied'> = [];
    if (typeof orient?.requestPermission === 'function') {
      results.push(await orient.requestPermission());
    }
    if (typeof motion?.requestPermission === 'function') {
      results.push(await motion.requestPermission());
    }
    return results.length === 0 || results.some((r) => r === 'granted');
  } catch {
    return false;
  }
}

export type ImuListener = (snapshot: ImuSnapshot) => void;

export class ImuService {
  private listeners = new Set<ImuListener>();
  private active = false;
  private beta = 0;
  private gamma = 0;
  private rotAlpha = 0;
  private rotBeta = 0;
  private rotGamma = 0;
  private hasOrientationData = false;
  private hasMotionData = false;
  private permissionGranted = false;
  private snapshot: ImuSnapshot = INITIAL_IMU_SNAPSHOT;

  private readonly onOrientation = (event: DeviceOrientationEvent): void => {
    if (event.beta === null && event.gamma === null) return;
    this.beta = finiteOrZero(event.beta);
    this.gamma = finiteOrZero(event.gamma);
    this.hasOrientationData = true;
    this.recompute();
  };

  private readonly onMotion = (event: DeviceMotionEvent): void => {
    const rate = event.rotationRate;
    if (!rate) return;
    if (rate.alpha === null && rate.beta === null && rate.gamma === null) return;
    this.rotAlpha = finiteOrZero(rate.alpha);
    this.rotBeta = finiteOrZero(rate.beta);
    this.rotGamma = finiteOrZero(rate.gamma);
    this.hasMotionData = true;
    this.recompute();
  };

  getSnapshot(): ImuSnapshot {
    return this.snapshot;
  }

  subscribe(listener: ImuListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.active || typeof window === 'undefined') return;
    if (
      typeof window.addEventListener !== 'function' ||
      (!('DeviceOrientationEvent' in window) && !('DeviceMotionEvent' in window))
    ) {
      return;
    }

    if (requiresIosSensorPermission() && !this.permissionGranted) {
      this.snapshot = {
        ...INITIAL_IMU_SNAPSHOT,
        needsPermission: true,
      };
      this.emit();
      return;
    }

    this.active = true;
    window.addEventListener('deviceorientation', this.onOrientation);
    window.addEventListener('devicemotion', this.onMotion);
  }

  async requestPermissionAndStart(): Promise<boolean> {
    const granted = await requestImuPermission();
    this.permissionGranted = granted;
    if (granted) {
      this.snapshot = {
        ...this.snapshot,
        needsPermission: false,
      };
      this.emit();
      this.start();
    } else {
      this.snapshot = {
        ...INITIAL_IMU_SNAPSHOT,
        needsPermission: false,
      };
      this.emit();
    }
    return granted;
  }

  stop(): void {
    if (this.active && typeof window !== 'undefined') {
      window.removeEventListener('deviceorientation', this.onOrientation);
      window.removeEventListener('devicemotion', this.onMotion);
    }
    this.active = false;
    this.hasOrientationData = false;
    this.hasMotionData = false;
    this.snapshot = INITIAL_IMU_SNAPSHOT;
    this.emit();
  }

  private recompute(): void {
    const evaluated = evaluateImu(
      this.beta,
      this.gamma,
      this.rotAlpha,
      this.rotBeta,
      this.rotGamma,
    );
    this.snapshot = {
      ...evaluated,
      available: this.hasOrientationData || this.hasMotionData,
      hasOrientationData: this.hasOrientationData,
      hasMotionData: this.hasMotionData,
      needsPermission: false,
    };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.snapshot);
    }
  }
}
