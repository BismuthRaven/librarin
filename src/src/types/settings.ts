export type ScanStageId = 'barcode' | 'cover' | 'blurb' | 'info_page';

export interface ScanStageConfig {
  id: ScanStageId;
  enabled: boolean;
}

export const DEFAULT_SCAN_FLOW: ScanStageConfig[] = [
  { id: 'barcode', enabled: true },
  { id: 'blurb', enabled: true },
  { id: 'cover', enabled: true },
  { id: 'info_page', enabled: true },
];

export function normalizeScanFlow(
  flow?: readonly ScanStageConfig[],
): ScanStageConfig[] {
  const validIds: ScanStageId[] = ['barcode', 'blurb', 'cover', 'info_page'];
  const validSet = new Set<ScanStageId>(validIds);
  const seen = new Set<ScanStageId>();
  const normalized: ScanStageConfig[] = [];

  if (Array.isArray(flow)) {
    const legacyDefault =
      flow.length === 4 &&
      flow.every(
        (stage, index) =>
          stage?.id === ['barcode', 'cover', 'blurb', 'info_page'][index],
      );
    const effectiveFlow = legacyDefault
      ? [
          flow[0],
          flow[2],
          flow[1],
          flow[3],
        ].filter((stage): stage is ScanStageConfig => Boolean(stage))
      : flow;

    for (const item of effectiveFlow) {
      if (item && validSet.has(item.id) && !seen.has(item.id)) {
        seen.add(item.id);
        normalized.push({ id: item.id, enabled: Boolean(item.enabled) });
      }
    }
  }

  for (const id of validIds) {
    if (!seen.has(id)) {
      normalized.push({ id, enabled: true });
    }
  }

  return normalized;
}

export interface EnrichmentProviderSettings {
  openLibrary: boolean;
  googleBooks: boolean;
  customApi: boolean;
}

export const MIN_SHOT_INTERVAL_SECONDS = 1;
export const MAX_SHOT_INTERVAL_SECONDS = 20;
export const DEFAULT_MIN_SHOT_INTERVAL_SECONDS = 3;

export function clampMinShotIntervalSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_MIN_SHOT_INTERVAL_SECONDS;
  }
  return Math.min(
    MAX_SHOT_INTERVAL_SECONDS,
    Math.max(MIN_SHOT_INTERVAL_SECONDS, Math.round(value)),
  );
}

export interface AppSettings {
  cameraDeviceId?: string;
  autoCaptureEnabled: boolean;
  sharpnessThreshold: number;
  holdDurationMs: number;
  minShotIntervalSeconds: number;
  audioChime: boolean;
  autoAdvanceSeconds: number;
  enabledProviders: EnrichmentProviderSettings;
  /** Base URL of a user-supplied metadata API server. */
  customApiUrl?: string;
  /** API key sent as X-Librarin-Key to the custom API server. */
  customApiKey?: string;
  defaultExportColumns: string[];
  thumbnailWidth: number;
  thumbnailHeight: number;
  stickyLocation?: string;
  stickyTags: string[];
  scanFlow: ScanStageConfig[];
}

export const DEFAULT_EXPORT_COLUMNS: string[] = [
  'title',
  'subtitle',
  'authors',
  'series',
  'seriesIndex',
  'isbn13',
  'isbn10',
  'publisher',
  'publishedDate',
  'pageCount',
  'genres',
  'tags',
  'location',
  'format',
  'condition',
  'readStatus',
  'personalRating',
  'ratingExternal',
  'ratingCount',
  'notes',
];

export const DEFAULT_SETTINGS: AppSettings = {
  autoCaptureEnabled: true,
  sharpnessThreshold: 120,
  holdDurationMs: 500,
  minShotIntervalSeconds: DEFAULT_MIN_SHOT_INTERVAL_SECONDS,
  audioChime: true,
  autoAdvanceSeconds: 10,
  enabledProviders: {
    openLibrary: true,
    googleBooks: true,
    customApi: false,
  },
  defaultExportColumns: DEFAULT_EXPORT_COLUMNS,
  thumbnailWidth: 120,
  thumbnailHeight: 160,
  stickyTags: [],
  scanFlow: DEFAULT_SCAN_FLOW.map((s) => ({ ...s })),
};
