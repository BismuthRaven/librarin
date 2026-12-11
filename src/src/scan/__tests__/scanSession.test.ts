import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, type AppSettings } from '../../types/settings';
import { buildScanSessionConfig } from '../scanSession';

describe('buildScanSessionConfig', () => {
  it('enables all workers for the default scan flow', () => {
    const config = buildScanSessionConfig(DEFAULT_SETTINGS);

    expect(config.enabledStages).toEqual([
      'barcode',
      'blurb',
      'cover',
      'info_page',
    ]);
    expect(config.needsBarcodeWorker).toBe(true);
    expect(config.needsOcrWorker).toBe(true);
    expect(config.needsVisionWorker).toBe(true);
    expect(config.sharpnessThreshold).toBe(DEFAULT_SETTINGS.sharpnessThreshold);
    expect(config.holdDurationMs).toBe(DEFAULT_SETTINGS.holdDurationMs);
    expect(config.autoAdvanceSeconds).toBe(DEFAULT_SETTINGS.autoAdvanceSeconds);
  });

  it('skips barcode worker when barcode stage is disabled', () => {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      scanFlow: [
        { id: 'barcode', enabled: false },
        { id: 'cover', enabled: true },
        { id: 'blurb', enabled: true },
        { id: 'info_page', enabled: false },
      ],
    };

    const config = buildScanSessionConfig(settings);

    expect(config.enabledStages).toEqual(['cover', 'blurb']);
    expect(config.needsBarcodeWorker).toBe(false);
    expect(config.needsOcrWorker).toBe(true);
    expect(config.needsVisionWorker).toBe(true);
  });

  it('skips OCR worker when both blurb and info_page are disabled', () => {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      scanFlow: [
        { id: 'cover', enabled: true },
        { id: 'barcode', enabled: true },
        { id: 'blurb', enabled: false },
        { id: 'info_page', enabled: false },
      ],
    };

    const config = buildScanSessionConfig(settings);

    expect(config.enabledStages).toEqual(['cover', 'barcode']);
    expect(config.needsBarcodeWorker).toBe(true);
    expect(config.needsOcrWorker).toBe(false);
    expect(config.needsVisionWorker).toBe(true);
  });

  it('disables all workers when all camera stages are disabled', () => {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      scanFlow: [
        { id: 'barcode', enabled: false },
        { id: 'cover', enabled: false },
        { id: 'blurb', enabled: false },
        { id: 'info_page', enabled: false },
      ],
    };

    const config = buildScanSessionConfig(settings);

    expect(config.enabledStages).toEqual([]);
    expect(config.needsBarcodeWorker).toBe(false);
    expect(config.needsOcrWorker).toBe(false);
    expect(config.needsVisionWorker).toBe(false);
  });

  it('snapshots scanFlow so later mutations do not alter the locked config', () => {
    const settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      scanFlow: DEFAULT_SETTINGS.scanFlow.map((s) => ({ ...s })),
    };

    const config = buildScanSessionConfig(settings);
    settings.scanFlow[0]!.enabled = false;

    expect(config.scanFlow[0]!.enabled).toBe(true);
  });

  it('uses barcode and artwork without OCR or auto-save for Music', () => {
    const config = buildScanSessionConfig({ ...DEFAULT_SETTINGS, scanFlow: [] }, 'music');

    expect(config.enabledStages).toEqual(['barcode', 'cover']);
    expect(config.needsBarcodeWorker).toBe(true);
    expect(config.needsVisionWorker).toBe(true);
    expect(config.needsOcrWorker).toBe(false);
    expect(config.autoAdvanceSeconds).toBe(0);
  });
});
