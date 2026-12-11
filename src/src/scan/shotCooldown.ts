import { clampMinShotIntervalSeconds } from '../types/settings';

/**
 * Computes the epoch timestamp (ms) before which automated capture must not
 * trigger another shot after a picture has completed.
 */
export function computeShotCooldownDeadline(
  capturedAtMs: number,
  minShotIntervalSeconds: number,
): number {
  const seconds = clampMinShotIntervalSeconds(minShotIntervalSeconds);
  return capturedAtMs + seconds * 1000;
}

/**
 * Returns remaining milliseconds in the inter-shot cooldown window, or 0 once
 * the minimum interval has elapsed.
 */
export function getShotCooldownRemainingMs(
  deadlineMs: number | null | undefined,
  nowMs: number,
): number {
  if (
    deadlineMs === null ||
    deadlineMs === undefined ||
    !Number.isFinite(deadlineMs)
  ) {
    return 0;
  }
  return Math.max(0, deadlineMs - nowMs);
}

/**
 * Returns whole seconds remaining (rounded up) for HUD countdown display, or 0
 * when no inter-shot cooldown is active.
 */
export function getShotCooldownRemainingSeconds(
  deadlineMs: number | null | undefined,
  nowMs: number,
): number {
  const remainingMs = getShotCooldownRemainingMs(deadlineMs, nowMs);
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

/**
 * True while automated capture loops must wait before taking the next picture.
 */
export function isShotCooldownActive(
  deadlineMs: number | null | undefined,
  nowMs: number,
): boolean {
  return getShotCooldownRemainingMs(deadlineMs, nowMs) > 0;
}
