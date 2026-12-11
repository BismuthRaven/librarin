import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEBUG_IMAGE_ENDPOINT,
  DEBUG_LOG_ENDPOINT,
  DebugLogger,
} from '../debugLogger';
import { TapUnlockTracker } from '../tapUnlock';
import {
  VisionTelemetryAggregator,
  type VisionTelemetrySummary,
} from '../visionTelemetry';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function makeJsonResponse(status: number, body: unknown, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? contentType : null,
    },
    json: async () => body,
  } as unknown as Response;
}

describe('TapUnlockTracker', () => {
  it('unlocks on the 10th tap within the window and resets afterwards', () => {
    const tracker = new TapUnlockTracker({ requiredTaps: 10, resetWindowMs: 2500 });
    for (let i = 1; i <= 9; i++) {
      const res = tracker.registerTap(1000 + i * 100);
      expect(res.unlocked).toBe(false);
      expect(res.count).toBe(i);
      expect(res.remaining).toBe(10 - i);
    }

    const tenth = tracker.registerTap(2000);
    expect(tenth.unlocked).toBe(true);
    expect(tenth.remaining).toBe(0);

    // Next tap starts a fresh sequence
    const next = tracker.registerTap(2100);
    expect(next.unlocked).toBe(false);
    expect(next.count).toBe(1);
  });

  it('resets the count if the gap between taps exceeds resetWindowMs', () => {
    const tracker = new TapUnlockTracker({ requiredTaps: 10, resetWindowMs: 1000 });
    tracker.registerTap(1000);
    tracker.registerTap(1200);
    const afterGap = tracker.registerTap(3000);
    expect(afterGap.count).toBe(1);
    expect(afterGap.unlocked).toBe(false);
  });
});

describe('DebugLogger', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not send any requests while disabled', () => {
    const fetchFn = vi.fn();
    const logger = new DebugLogger({
      fetchFn: fetchFn as unknown as typeof fetch,
      storage: createMemoryStorage(),
    });

    logger.log('info', 'test', 'should be ignored');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(logger.getState().enabled).toBe(false);
  });

  it('refuses to enable and stops when server returns 404 or non-JSON (e.g. GitHub Pages)', async () => {
    const fetch404 = vi.fn(async () => makeJsonResponse(404, {}, 'text/html'));
    const storage = createMemoryStorage();
    const logger = new DebugLogger({
      fetchFn: fetch404 as unknown as typeof fetch,
      storage,
    });

    const ok = await logger.enable();
    expect(ok).toBe(false);
    expect(logger.getState().enabled).toBe(false);
    expect(logger.getState().status).toBe('stopped');
    expect(fetch404).toHaveBeenCalledTimes(1);
    expect(fetch404).toHaveBeenCalledWith(
      DEBUG_LOG_ENDPOINT,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(storage.getItem('librarin.debugLog.enabled')).toBeNull();
  });

  it('refuses to enable when server returns HTML 200 (SPA fallback)', async () => {
    const fetchHtml = vi.fn(async () =>
      makeJsonResponse(200, '<html></html>', 'text/html; charset=utf-8'),
    );
    const logger = new DebugLogger({
      fetchFn: fetchHtml as unknown as typeof fetch,
      storage: createMemoryStorage(),
    });

    const ok = await logger.enable();
    expect(ok).toBe(false);
    expect(logger.getState().status).toBe('stopped');
  });

  it('enables when server probe succeeds, batches logs, and stops on first POST failure', async () => {
    let postAttempt = 0;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return makeJsonResponse(200, { ok: true, debugLog: true });
      }
      postAttempt += 1;
      if (postAttempt === 1) {
        return makeJsonResponse(200, { ok: true, accepted: 1 });
      }
      // Simulate server going away / stopping debug mode
      throw new Error('Network error');
    });

    const storage = createMemoryStorage();
    const logger = new DebugLogger({
      fetchFn: fetchFn as unknown as typeof fetch,
      storage,
      flushIntervalMs: 60_000,
      clientId: 'phone-1',
    });

    const enabled = await logger.enable();
    expect(enabled).toBe(true);
    expect(logger.getState().status).toBe('active');
    expect(storage.getItem('librarin.debugLog.enabled')).toBe('1');

    // Initial "enabled" log was flushed on enable()
    await vi.waitFor(() => {
      expect(logger.getState().sentCount).toBe(1);
    });

    // Queue another log and flush -> second POST fails -> logger stops immediately
    logger.log('warn', 'scan', 'Low sharpness frame', { sharpness: 42 });
    const flushed = await logger.flush();
    expect(flushed).toBe(false);
    expect(logger.getState().enabled).toBe(false);
    expect(logger.getState().status).toBe('stopped');
    expect(storage.getItem('librarin.debugLog.enabled')).toBeNull();

    // Subsequent logs do not trigger further network calls
    const callCountAfterStop = fetchFn.mock.calls.length;
    logger.log('error', 'scan', 'Should not be sent');
    await logger.flush();
    expect(fetchFn.mock.calls.length).toBe(callCountAfterStop);
  });

  it('restores original console methods on disable', async () => {
    const fetchFn = vi.fn(async () =>
      makeJsonResponse(200, { ok: true, debugLog: true }),
    );
    const origLog = console.log;
    const logger = new DebugLogger({
      fetchFn: fetchFn as unknown as typeof fetch,
      storage: createMemoryStorage(),
      flushIntervalMs: 60_000,
    });

    await logger.enable();
    expect(console.log).not.toBe(origLog);

    logger.disable();
    expect(console.log).toBe(origLog);
    expect(logger.getState().status).toBe('off');
  });

  it('uploads captured images to /__debug/images when enabled and stops if upload fails', async () => {
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        return makeJsonResponse(200, { ok: true, debugLog: true, debugImages: true });
      }
      if (url.startsWith(DEBUG_IMAGE_ENDPOINT)) {
        return makeJsonResponse(200, { ok: true, file: 'test.jpg', bytes: 4 });
      }
      return makeJsonResponse(200, { ok: true, accepted: 1 });
    });

    const logger = new DebugLogger({
      fetchFn: fetchFn as unknown as typeof fetch,
      storage: createMemoryStorage(),
      flushIntervalMs: 60_000,
      clientId: 'phone-2',
    });

    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' });

    // Disabled -> no upload
    expect(
      await logger.sendImage(blob, { step: 'blurb', variant: 'processed', draftId: 'draft-1' }),
    ).toBe(false);
    expect(fetchFn).not.toHaveBeenCalled();

    // Enabled -> POSTs binary blob with query metadata
    await logger.enable();
    const uploaded = await logger.sendImage(blob, {
      step: 'blurb',
      variant: 'raw',
      draftId: 'draft-1',
    });
    expect(uploaded).toBe(true);
    expect(fetchFn).toHaveBeenCalledWith(
      `${DEBUG_IMAGE_ENDPOINT}?clientId=phone-2&step=blurb&variant=raw&draftId=draft-1`,
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      }),
    );

    // Server error on image upload stops debug logging
    fetchFn.mockRejectedValueOnce(new Error('offline'));
    const failed = await logger.sendImage(blob, { step: 'cover', variant: 'processed' });
    expect(failed).toBe(false);
    expect(logger.getState().enabled).toBe(false);
    expect(logger.getState().status).toBe('stopped');
  });
});

describe('VisionTelemetryAggregator', () => {
  it('aggregates vision ticks into periodic min/avg/max summaries and flushes on step change', () => {
    const emitted: VisionTelemetrySummary[] = [];
    const agg = new VisionTelemetryAggregator(
      (_level, _source, _msg, summary) => {
        emitted.push(summary);
      },
      2000,
    );

    agg.record(
      {
        step: 'cover',
        sharpness: 80,
        motion: 12,
        isSteady: false,
        waitingForNextSubject: false,
        holdProgress: 0,
        grabMs: 4,
        evalMs: 18,
        frameWidth: 960,
        frameHeight: 720,
      },
      1000,
    );
    agg.record(
      {
        step: 'cover',
        sharpness: 160,
        motion: 2,
        isSteady: true,
        waitingForNextSubject: false,
        holdProgress: 0.6,
        grabMs: 6,
        evalMs: 22,
        frameWidth: 960,
        frameHeight: 720,
      },
      2000,
    );
    expect(emitted).toHaveLength(0);

    // Reaching the 2000ms window flushes automatically
    agg.record(
      {
        step: 'cover',
        sharpness: 120,
        motion: 4,
        isSteady: true,
        waitingForNextSubject: false,
        holdProgress: 0.9,
        grabMs: 5,
        evalMs: 20,
        frameWidth: 960,
        frameHeight: 720,
      },
      3000,
    );

    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      step: 'cover',
      ticks: 3,
      windowMs: 2000,
      fps: 1.5,
      frameSize: '960x720',
      sharpnessMin: 80,
      sharpnessAvg: 120,
      sharpnessMax: 160,
      motionMin: 2,
      motionAvg: 6,
      motionMax: 12,
      steadyTicks: 2,
      waitingTicks: 0,
      maxHoldProgress: 0.9,
      grabMsAvg: 5,
      evalMsAvg: 20,
      evalMsMax: 22,
    });

    // Recording a new step flushes the prior partial window immediately
    agg.record(
      {
        step: 'blurb',
        sharpness: 200,
        motion: Number.POSITIVE_INFINITY,
        isSteady: false,
        waitingForNextSubject: true,
        holdProgress: 0,
        grabMs: 3,
        evalMs: 15,
        frameWidth: 960,
        frameHeight: 720,
      },
      3500,
    );
    agg.record(
      {
        step: 'info_page',
        sharpness: 210,
        motion: 1,
        isSteady: true,
        waitingForNextSubject: false,
        holdProgress: 0.2,
        grabMs: 3,
        evalMs: 14,
        frameWidth: 960,
        frameHeight: 720,
      },
      4000,
    );

    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      step: 'blurb',
      ticks: 1,
      waitingTicks: 1,
      motionAvg: 0,
    });
  });
});
