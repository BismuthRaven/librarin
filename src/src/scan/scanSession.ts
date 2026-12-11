import type { CatalogKind } from '../types/book';
import {
  clampMinShotIntervalSeconds,
  type AppSettings,
  type ScanStageId,
} from '../types/settings';

export type ScanSessionPhase = 'setup' | 'initializing' | 'scanning';

export const MUSIC_SCAN_FLOW = [
  { id: 'barcode', enabled: true },
  { id: 'cover', enabled: true },
] as const satisfies ReadonlyArray<AppSettings['scanFlow'][number]>;

export interface ScanSessionConfig {
  scanFlow: AppSettings['scanFlow'];
  enabledStages: ScanStageId[];
  needsBarcodeWorker: boolean;
  needsOcrWorker: boolean;
  needsVisionWorker: boolean;
  autoCaptureEnabled: boolean;
  sharpnessThreshold: number;
  holdDurationMs: number;
  minShotIntervalSeconds: number;
  autoAdvanceSeconds: number;
  audioChime: boolean;
  cameraDeviceId?: string;
}

/**
 * Snapshot and derive the locked-in session configuration from user settings.
 * Used during the once-off pre-session initialization step before entering the
 * camera scanning loop.
 */
export function buildScanSessionConfig(
  settings: AppSettings,
  mediaType: CatalogKind = 'books',
): ScanSessionConfig {
  const scanFlow = (mediaType === 'music' ? MUSIC_SCAN_FLOW : settings.scanFlow)
    .map((stage) => ({ ...stage }));
  const enabledStages = scanFlow.filter((s) => s.enabled).map((s) => s.id);
  const enabledSet = new Set<ScanStageId>(enabledStages);

  return {
    scanFlow,
    enabledStages,
    needsBarcodeWorker: enabledSet.has('barcode'),
    needsOcrWorker: enabledSet.has('blurb') || enabledSet.has('info_page'),
    needsVisionWorker: enabledStages.length > 0,
    autoCaptureEnabled: settings.autoCaptureEnabled,
    sharpnessThreshold: settings.sharpnessThreshold,
    holdDurationMs: settings.holdDurationMs,
    minShotIntervalSeconds: clampMinShotIntervalSeconds(
      settings.minShotIntervalSeconds,
    ),
    autoAdvanceSeconds: mediaType === 'music' ? 0 : settings.autoAdvanceSeconds,
    audioChime: settings.audioChime,
    cameraDeviceId: settings.cameraDeviceId,
  };
}
