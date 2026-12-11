import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IMU_LEVEL_THRESHOLD_DEG,
  IMU_STEADY_THRESHOLD_RAD_S,
  ImuService,
  evaluateImu,
  requestImuPermission,
} from '../imuService';

describe('imuService', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('evaluateImu reports level within ±4 degrees and tilted beyond', () => {
    const level = evaluateImu(2.0, -3.0, 0, 0, 0);
    expect(level.tiltDeg).toBeCloseTo(Math.hypot(2, 3), 5);
    expect(level.tiltDeg).toBeLessThanOrEqual(IMU_LEVEL_THRESHOLD_DEG);
    expect(level.isLevel).toBe(true);

    const tilted = evaluateImu(5.0, 4.0, 0, 0, 0);
    expect(tilted.tiltDeg).toBeGreaterThan(IMU_LEVEL_THRESHOLD_DEG);
    expect(tilted.isLevel).toBe(false);
    expect(tilted.offsetX).toBeGreaterThan(0);
    expect(tilted.offsetY).toBeGreaterThan(0);
  });

  it('evaluateImu gates steadiness at 0.05 rad/s', () => {
    // 2 deg/s ≈ 0.0349 rad/s -> steady
    const steady = evaluateImu(0, 0, 1, 1, 1);
    expect(steady.angularSpeed).toBeLessThan(IMU_STEADY_THRESHOLD_RAD_S);
    expect(steady.isSteady).toBe(true);

    // 5 deg/s ≈ 0.087 rad/s -> shaky
    const shaky = evaluateImu(0, 0, 5, 0, 0);
    expect(shaky.angularSpeed).toBeGreaterThanOrEqual(IMU_STEADY_THRESHOLD_RAD_S);
    expect(shaky.isSteady).toBe(false);
  });

  it('degrades gracefully when window lacks sensor events', () => {
    vi.stubGlobal('window', {});
    const service = new ImuService();
    service.start();
    expect(service.getSnapshot().available).toBe(false);
    expect(service.getSnapshot().isSteady).toBe(true);
    service.stop();
  });

  it('handles iOS permission rejection without throwing or blocking', async () => {
    vi.stubGlobal('window', {
      DeviceOrientationEvent: {
        requestPermission: vi.fn().mockRejectedValue(new Error('denied')),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });

    expect(await requestImuPermission()).toBe(false);

    const service = new ImuService();
    service.start();
    expect(service.getSnapshot().needsPermission).toBe(true);

    const granted = await service.requestPermissionAndStart();
    expect(granted).toBe(false);
    expect(service.getSnapshot().available).toBe(false);
    expect(service.getSnapshot().needsPermission).toBe(false);
  });

  it('streams orientation and motion events into snapshots and cleans up on stop', () => {
    const handlers = new Map<string, (e: Event) => void>();
    vi.stubGlobal('window', {
      DeviceOrientationEvent: function DeviceOrientationEvent() {},
      DeviceMotionEvent: function DeviceMotionEvent() {},
      addEventListener: vi.fn((type: string, fn: (e: Event) => void) => {
        handlers.set(type, fn);
      }),
      removeEventListener: vi.fn((type: string) => {
        handlers.delete(type);
      }),
    });

    const service = new ImuService();
    service.start();

    handlers.get('deviceorientation')?.({
      beta: 1.5,
      gamma: -1.0,
    } as unknown as Event);
    expect(service.getSnapshot().available).toBe(true);
    expect(service.getSnapshot().hasOrientationData).toBe(true);
    expect(service.getSnapshot().isLevel).toBe(true);

    handlers.get('devicemotion')?.({
      rotationRate: { alpha: 10, beta: 0, gamma: 0 },
    } as unknown as Event);
    expect(service.getSnapshot().hasMotionData).toBe(true);
    expect(service.getSnapshot().isSteady).toBe(false);

    service.stop();
    expect(handlers.size).toBe(0);
    expect(service.getSnapshot().available).toBe(false);
  });
});
