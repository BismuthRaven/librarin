import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react';
import {
  AlertTriangle,
  Camera,
  Check,
  CheckSquare,
  Download,
  FileSpreadsheet,
  Globe,
  HardDrive,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
} from 'lucide-react';
import { listVideoDevices } from '../camera/cameraService';
import {
  clearLocalCatalog,
  exportFullBackupZip,
  importFullBackupZip,
} from '../db/backupService';
import {
  getSettings,
  requestPersistentStorage,
  saveSettings,
} from '../db/bookRepository';
import { db } from '../db/catalogDb';
import { fetchMetadataViaCustomApi } from '../enrichment/customApiClient';
import {
  DEFAULT_ENABLED_COLUMN_IDS,
  EXPORT_COLUMNS,
} from '../export/exportColumns';
import {
  DEFAULT_SETTINGS,
  MAX_SHOT_INTERVAL_SECONDS,
  MIN_SHOT_INTERVAL_SECONDS,
  clampMinShotIntervalSeconds,
  type AppSettings,
} from '../types/settings';

type ThumbnailPresetId = 'small' | 'medium' | 'large';

const THUMBNAIL_PRESETS: Record<
  ThumbnailPresetId,
  { label: string; width: number; height: number; desc: string }
> = {
  small: { label: 'Small', width: 90, height: 120, desc: '90 x 120 px' },
  medium: { label: 'Medium', width: 120, height: 160, desc: '120 x 160 px' },
  large: { label: 'Large', width: 180, height: 240, desc: '180 x 240 px' },
};

const COLUMN_PRESETS: Record<
  'essential' | 'standard' | 'all',
  { label: string; columns: string[] }
> = {
  essential: {
    label: 'Essential',
    columns: ['title', 'authors', 'isbn13', 'location', 'readStatus', 'notes'],
  },
  standard: {
    label: 'Standard',
    columns: DEFAULT_ENABLED_COLUMN_IDS,
  },
  all: {
    label: 'All Fields',
    columns: EXPORT_COLUMNS.map((c) => c.id),
  },
};

function getThumbnailPreset(width: number, height: number): ThumbnailPresetId {
  if (width <= 100 && height <= 135) return 'small';
  if (width >= 160 && height >= 210) return 'large';
  return 'medium';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function SettingsView() {
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);

  const [proxyTestStatus, setProxyTestStatus] = useState<{
    kind: 'idle' | 'testing' | 'ok' | 'error';
    message?: string;
  }>({ kind: 'idle' });

  const [storageInfo, setStorageInfo] = useState<{
    supported: boolean;
    usage?: number;
    quota?: number;
    persisted?: boolean;
    persistSupported: boolean;
    bookCount: number;
    mediaCount: number;
  }>({
    supported: false,
    persistSupported: false,
    bookCount: 0,
    mediaCount: 0,
  });
  const [persistBusy, setPersistBusy] = useState(false);

  const [backupBusy, setBackupBusy] = useState(false);
  const [backupProgress, setBackupProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [backupMessage, setBackupMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const [restoreMode, setRestoreMode] = useState<'merge' | 'replace'>('merge');
  const restoreInputRef = useRef<HTMLInputElement | null>(null);

  const [clearConfirmStep, setClearConfirmStep] = useState<0 | 1 | 2>(0);
  const [clearBusy, setClearBusy] = useState(false);

  const refreshStorageStats = useCallback(async () => {
    const [bookCount, mediaCount] = await Promise.all([
      db.books.count(),
      db.media.count(),
    ]);

    const storageApi =
      typeof navigator !== 'undefined' ? navigator.storage : undefined;
    const persistSupported = Boolean(
      storageApi && typeof storageApi.persist === 'function',
    );

    let persisted: boolean | undefined;
    if (storageApi && typeof storageApi.persisted === 'function') {
      try {
        persisted = await storageApi.persisted();
      } catch {
        // Ignore persisted() errors in restricted contexts
      }
    }

    if (storageApi && typeof storageApi.estimate === 'function') {
      try {
        const estimate = await storageApi.estimate();
        setStorageInfo({
          supported: true,
          usage: estimate.usage,
          quota: estimate.quota,
          persisted,
          persistSupported,
          bookCount,
          mediaCount,
        });
        return;
      } catch {
        // Ignore estimate errors in restricted contexts
      }
    }

    setStorageInfo({
      supported: false,
      persisted,
      persistSupported,
      bookCount,
      mediaCount,
    });
  }, []);

  const handleRequestPersistentStorage = async () => {
    setPersistBusy(true);
    try {
      await requestPersistentStorage();
      await refreshStorageStats();
    } finally {
      setPersistBusy(false);
    }
  };

  const refreshDevices = useCallback(async () => {
    setDevicesLoading(true);
    try {
      const list = await listVideoDevices();
      setDevices(list);
    } catch {
      setDevices([]);
    } finally {
      setDevicesLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [loaded] = await Promise.all([
          getSettings(),
          refreshStorageStats(),
          refreshDevices(),
        ]);
        if (!cancelled) {
          setSettings(loaded);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [refreshDevices, refreshStorageStats]);

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>, notice = 'Saved') => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
        enabledProviders: {
          ...prev.enabledProviders,
          ...patch.enabledProviders,
        },
      }));
      const saved = await saveSettings(patch);
      setSettings(saved);
      setSavedNotice(notice);
      window.setTimeout(() => {
        setSavedNotice((current) => (current === notice ? null : current));
      }, 1800);
    },
    [],
  );

  const handleTestCustomApi = async () => {
    const url = settings.customApiUrl?.trim();
    if (!url) {
      setProxyTestStatus({
        kind: 'error',
        message: 'Enter a custom API URL first.',
      });
      return;
    }

    setProxyTestStatus({ kind: 'testing', message: 'Testing connection...' });
    try {
      // Probe with a well-known ISBN-13
      const result = await fetchMetadataViaCustomApi(
        '9780441172719',
        url,
        settings.customApiKey,
        { timeoutMs: 6000 },
      );
      if (result) {
        setProxyTestStatus({
          kind: 'ok',
          message: `Connected! Sample rating: ${result.ratingExternal ?? 'ok'}`,
        });
      } else {
        setProxyTestStatus({
          kind: 'error',
          message:
            'API did not return valid metadata. Check URL, API key, CORS headers, or server logs.',
        });
      }
    } catch (err) {
      setProxyTestStatus({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Connection failed.',
      });
    }
  };

  const handleDownloadBackup = async () => {
    if (backupBusy) return;
    setBackupBusy(true);
    setBackupMessage(null);
    setBackupProgress({ done: 0, total: 1 });

    try {
      const blob = await exportFullBackupZip((done, total) =>
        setBackupProgress({ done, total }),
      );
      const dateStr = new Date().toISOString().slice(0, 10);
      triggerDownload(blob, `librarin-backup-${dateStr}.zip`);
      setBackupMessage({
        kind: 'success',
        text: `Backup archive downloaded (${formatBytes(blob.size)}).`,
      });
    } catch (err) {
      setBackupMessage({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Failed to create backup archive.',
      });
    } finally {
      setBackupBusy(false);
      setBackupProgress(null);
    }
  };

  const handleRestoreFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || backupBusy) return;

    setBackupBusy(true);
    setBackupMessage(null);
    setBackupProgress({ done: 0, total: 1 });

    try {
      const result = await importFullBackupZip(
        file,
        restoreMode,
        (done, total) => setBackupProgress({ done, total }),
      );
      const reloadedSettings = await getSettings();
      setSettings(reloadedSettings);
      await refreshStorageStats();

      setBackupMessage({
        kind: 'success',
        text:
          restoreMode === 'replace'
            ? `Restored ${result.imported} item(s) and replaced local catalog.`
            : `Merged backup: imported ${result.imported} item(s), skipped ${result.skipped} existing.`,
      });
    } catch (err) {
      setBackupMessage({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Failed to restore from backup archive.',
      });
    } finally {
      setBackupBusy(false);
      setBackupProgress(null);
    }
  };

  const handleClearCatalog = async () => {
    if (clearBusy) return;
    setClearBusy(true);
    try {
      await clearLocalCatalog();
      await refreshStorageStats();
      setClearConfirmStep(0);
      setBackupMessage({
        kind: 'success',
        text: 'Local catalog and media cleared.',
      });
    } catch (err) {
      setBackupMessage({
        kind: 'error',
        text:
          err instanceof Error ? err.message : 'Failed to clear local catalog.',
      });
    } finally {
      setClearBusy(false);
    }
  };

  const activeThumbPreset = useMemo(
    () => getThumbnailPreset(settings.thumbnailWidth, settings.thumbnailHeight),
    [settings.thumbnailWidth, settings.thumbnailHeight],
  );

  const selectedColSet = useMemo(
    () => new Set(settings.defaultExportColumns),
    [settings.defaultExportColumns],
  );

  const allExternalDisabled =
    !settings.enabledProviders.openLibrary &&
    !settings.enabledProviders.googleBooks &&
    !settings.enabledProviders.customApi;

  if (loading) {
    return (
      <section className="editorial-panel">
        <p className="panel-lead">Loading settings…</p>
      </section>
    );
  }

  return (
    <div className="settings-stack">
      <section className="editorial-panel" aria-labelledby="settings-heading">
        <div className="settings-header-row">
          <div>
            <p className="panel-kicker">Colophon &amp; Preferences</p>
            <h2 id="settings-heading" className="panel-title">
              Scanner &amp; Storage Settings
            </h2>
          </div>
          {savedNotice ? (
            <span className="settings-saved-pill" role="status" aria-live="polite">
              <Check size={14} aria-hidden="true" />
              {savedNotice}
            </span>
          ) : null}
        </div>
        <hr className="panel-rule" />
        <p className="panel-lead">
          Configure camera capture sensitivity, metadata enrichment providers,
          spreadsheet export defaults, and full offline backup/restore.
        </p>
      </section>

      {/* 1. Camera & Capture */}
      <section className="editorial-panel" aria-labelledby="settings-camera-heading">
        <div className="settings-section-title">
          <Camera size={18} aria-hidden="true" />
          <h3 id="settings-camera-heading">Camera &amp; Capture</h3>
        </div>

        <div className="settings-grid">
          <div className="form-field">
            <label htmlFor="setting-camera-device">Default Camera</label>
            <div className="settings-inline-control">
              <select
                id="setting-camera-device"
                className="form-select"
                value={settings.cameraDeviceId ?? ''}
                onChange={(e) =>
                  void updateSettings({
                    cameraDeviceId: e.target.value || undefined,
                  })
                }
              >
                <option value="">Auto (Prefer Back / Environment)</option>
                {devices.map((device, index) => (
                  <option key={device.deviceId} value={device.deviceId}>
                    {device.label || `Camera ${index + 1}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={() => void refreshDevices()}
                disabled={devicesLoading}
                title="Refresh camera list"
              >
                <RefreshCw
                  size={14}
                  className={devicesLoading ? 'spin' : undefined}
                  aria-hidden="true"
                />
                Refresh
              </button>
            </div>
            <span className="settings-hint">
              Device labels appear after camera permission has been granted once.
            </span>
          </div>

          <div className="form-field">
            <label className="settings-switch-row">
              <input
                type="checkbox"
                checked={settings.autoCaptureEnabled}
                onChange={(e) =>
                  void updateSettings({ autoCaptureEnabled: e.target.checked })
                }
              />
              <span>Enable Auto-Capture (Best-Shot Hold)</span>
            </label>
            <span className="settings-hint">
              Automatically snaps cover, blurb, and info-page photos when the
              item is sharp and held steady.
            </span>
          </div>

          <div className="form-field">
            <label htmlFor="setting-sharpness">
              Sharpness Threshold:{' '}
              <strong className="mono">{settings.sharpnessThreshold}</strong>
            </label>
            <input
              id="setting-sharpness"
              type="range"
              min={40}
              max={250}
              step={5}
              value={settings.sharpnessThreshold}
              onChange={(e) =>
                void updateSettings({
                  sharpnessThreshold: Number(e.target.value),
                })
              }
            />
            <span className="settings-hint">
              Lower values capture faster in dim lighting; higher values wait
              for crisper focus.
            </span>
          </div>

          <div className="form-field">
            <label htmlFor="setting-min-shot-interval">
              Min Time Between Shots:{' '}
              <strong className="mono">{settings.minShotIntervalSeconds}s</strong>
            </label>
            <input
              id="setting-min-shot-interval"
              type="range"
              min={MIN_SHOT_INTERVAL_SECONDS}
              max={MAX_SHOT_INTERVAL_SECONDS}
              step={1}
              value={settings.minShotIntervalSeconds}
              onChange={(e) =>
                void updateSettings({
                  minShotIntervalSeconds: clampMinShotIntervalSeconds(
                    Number(e.target.value),
                  ),
                })
              }
            />
            <span className="settings-hint">
              Minimum pause between automated captures so you can reposition or
              flip the item ({MIN_SHOT_INTERVAL_SECONDS}s–
              {MAX_SHOT_INTERVAL_SECONDS}s).
            </span>
          </div>

          <div className="form-field">
            <label htmlFor="setting-hold-ms">
              Hold-Steady Duration (ms):{' '}
              <strong className="mono">{settings.holdDurationMs} ms</strong>
            </label>
            <input
              id="setting-hold-ms"
              type="range"
              min={200}
              max={1500}
              step={50}
              value={settings.holdDurationMs}
              onChange={(e) =>
                void updateSettings({
                  holdDurationMs: Number(e.target.value),
                })
              }
            />
          </div>

          <div className="form-field">
            <label htmlFor="setting-auto-advance">
              Auto-Advance Countdown (seconds, 0 = manual)
            </label>
            <input
              id="setting-auto-advance"
              type="number"
              className="form-input"
              min={0}
              max={30}
              step={1}
              value={settings.autoAdvanceSeconds}
              onChange={(e) => {
                const parsed = Math.max(
                  0,
                  Math.min(30, Math.round(Number(e.target.value) || 0)),
                );
                void updateSettings({ autoAdvanceSeconds: parsed });
              }}
            />
          </div>

          <div className="form-field">
            <label className="settings-switch-row">
              <input
                type="checkbox"
                checked={settings.audioChime}
                onChange={(e) =>
                  void updateSettings({ audioChime: e.target.checked })
                }
              />
              <span>Audio Chime on Capture &amp; Save</span>
            </label>
          </div>
        </div>
      </section>

      {/* 2. Enrichment & Privacy */}
      <section className="editorial-panel" aria-labelledby="settings-enrichment-heading">
        <div className="settings-section-title">
          <Globe size={18} aria-hidden="true" />
          <h3 id="settings-enrichment-heading">Enrichment &amp; Privacy</h3>
        </div>

        <div className="settings-privacy-note">
          <ShieldCheck size={18} aria-hidden="true" />
          <div>
            <strong>Local-First Privacy:</strong> All photos, OCR text, and
            catalog records live strictly in your browser&apos;s IndexedDB.{' '}
            {allExternalDisabled
              ? 'All external lookups are disabled — zero data leaves this device.'
              : 'Only ISBN / title queries are sent to the enabled providers below when online.'}
          </div>
        </div>

        <div className="settings-grid">
          <div className="form-field">
            <label className="settings-switch-row">
              <input
                type="checkbox"
                checked={settings.enabledProviders.openLibrary}
                onChange={(e) =>
                  void updateSettings({
                    enabledProviders: {
                      ...settings.enabledProviders,
                      openLibrary: e.target.checked,
                    },
                  })
                }
              />
              <span>Open Library API (Free, no key required)</span>
            </label>
          </div>

          <div className="form-field">
            <label className="settings-switch-row">
              <input
                type="checkbox"
                checked={settings.enabledProviders.googleBooks}
                onChange={(e) =>
                  void updateSettings({
                    enabledProviders: {
                      ...settings.enabledProviders,
                      googleBooks: e.target.checked,
                    },
                  })
                }
              />
              <span>Google Books API (Free, no key required)</span>
            </label>
          </div>

          <div className="form-field settings-span-2">
            <label className="settings-switch-row">
              <input
                type="checkbox"
                checked={settings.enabledProviders.customApi}
                onChange={(e) =>
                  void updateSettings({
                    enabledProviders: {
                      ...settings.enabledProviders,
                      customApi: e.target.checked,
                    },
                  })
                }
              />
              <span>Custom Metadata API (ratings &amp; extra fields)</span>
            </label>
          </div>

          <div className="form-field settings-span-2">
            <label htmlFor="setting-custom-api-url">
              Custom API URL (optional)
            </label>
            <div className="settings-inline-control">
              <input
                id="setting-custom-api-url"
                type="url"
                className="form-input"
                placeholder="https://your-server.example.com"
                value={settings.customApiUrl ?? ''}
                onChange={(e) =>
                  void updateSettings({
                    customApiUrl: e.target.value.trim() || undefined,
                  })
                }
              />
              <button
                type="button"
                className="btn-secondary"
                onClick={() => void handleTestCustomApi()}
                disabled={proxyTestStatus.kind === 'testing'}
              >
                {proxyTestStatus.kind === 'testing' ? (
                  <Loader2 size={15} className="spin" aria-hidden="true" />
                ) : null}
                Test Connection
              </button>
            </div>
          </div>

          <div className="form-field settings-span-2">
            <label htmlFor="setting-custom-api-key">
              Custom API Key (optional)
            </label>
            <input
              id="setting-custom-api-key"
              type="password"
              className="form-input"
              placeholder="API key for your custom server"
              value={settings.customApiKey ?? ''}
              onChange={(e) =>
                void updateSettings({
                  customApiKey: e.target.value.trim() || undefined,
                })
              }
            />
          </div>

          <div className="form-field settings-span-2">
            {proxyTestStatus.kind !== 'idle' && proxyTestStatus.message ? (
              <p
                className={`settings-proxy-status ${
                  proxyTestStatus.kind === 'ok'
                    ? 'is-ok'
                    : proxyTestStatus.kind === 'error'
                      ? 'is-error'
                      : ''
                }`}
              >
                {proxyTestStatus.message}
              </p>
            ) : null}
          </div>
        </div>
      </section>

      {/* 3. Export Defaults */}
      <section className="editorial-panel" aria-labelledby="settings-export-heading">
        <div className="settings-section-title">
          <FileSpreadsheet size={18} aria-hidden="true" />
          <h3 id="settings-export-heading">Export Defaults</h3>
        </div>

        <div className="form-field">
          <label>Default Embedded Thumbnail Size</label>
          <div className="settings-preset-row">
            {(Object.keys(THUMBNAIL_PRESETS) as ThumbnailPresetId[]).map((id) => {
              const preset = THUMBNAIL_PRESETS[id];
              const active = activeThumbPreset === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`settings-preset-btn ${active ? 'is-active' : ''}`}
                  aria-pressed={active}
                  onClick={() =>
                    void updateSettings({
                      thumbnailWidth: preset.width,
                      thumbnailHeight: preset.height,
                    })
                  }
                >
                  <strong>{preset.label}</strong>
                  <span>{preset.desc}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="form-field" style={{ marginTop: '1rem' }}>
          <div className="export-columns-header">
            <label>
              Default Export Columns ({settings.defaultExportColumns.length}{' '}
              selected)
            </label>
            <div className="export-columns-actions">
              {(
                Object.keys(COLUMN_PRESETS) as Array<
                  keyof typeof COLUMN_PRESETS
                >
              ).map((presetKey) => (
                <button
                  key={presetKey}
                  type="button"
                  className="btn-inline-toggle"
                  onClick={() =>
                    void updateSettings({
                      defaultExportColumns: COLUMN_PRESETS[presetKey].columns,
                    })
                  }
                >
                  {COLUMN_PRESETS[presetKey].label}
                </button>
              ))}
            </div>
          </div>

          <div className="export-columns-grid">
            {EXPORT_COLUMNS.map((col) => {
              const checked = selectedColSet.has(col.id);
              return (
                <button
                  key={col.id}
                  type="button"
                  className={`export-col-chip ${checked ? 'is-checked' : ''}`}
                  aria-pressed={checked}
                  onClick={() => {
                    const next = checked
                      ? settings.defaultExportColumns.filter(
                          (c) => c !== col.id,
                        )
                      : [...settings.defaultExportColumns, col.id];
                    if (next.length > 0) {
                      void updateSettings({ defaultExportColumns: next });
                    }
                  }}
                >
                  {checked ? (
                    <CheckSquare size={14} aria-hidden="true" />
                  ) : (
                    <Square size={14} aria-hidden="true" />
                  )}
                  <span>{col.header}</span>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* 4. Data & Backup */}
      <section className="editorial-panel" aria-labelledby="settings-backup-heading">
        <div className="settings-section-title">
          <HardDrive size={18} aria-hidden="true" />
          <h3 id="settings-backup-heading">Data &amp; Backup</h3>
        </div>

        <div className="settings-storage-card">
          <div className="settings-storage-stat">
            <span className="settings-storage-label">Catalog Records</span>
            <strong className="mono">{storageInfo.bookCount} items</strong>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-label">Stored Media Sets</span>
            <strong className="mono">{storageInfo.mediaCount} items</strong>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-label">Browser Storage Used</span>
            <strong className="mono">
              {storageInfo.supported && storageInfo.usage !== undefined
                ? `${formatBytes(storageInfo.usage)}${
                    storageInfo.quota
                      ? ` / ${formatBytes(storageInfo.quota)}`
                      : ''
                  }`
                : 'Estimate unavailable in this browser'}
            </strong>
          </div>
          <div className="settings-storage-stat">
            <span className="settings-storage-label">Persistent Storage</span>
            <strong className="mono">
              {storageInfo.persisted === true
                ? 'Protected'
                : storageInfo.persisted === false
                  ? 'Not guaranteed'
                  : 'Unavailable'}
            </strong>
            {storageInfo.persistSupported && storageInfo.persisted !== true ? (
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={() => void handleRequestPersistentStorage()}
                disabled={persistBusy}
              >
                {persistBusy ? 'Requesting…' : 'Request Persistent Storage'}
              </button>
            ) : null}
          </div>
        </div>

        <div className="settings-backup-actions">
          <button
            type="button"
            className="btn-primary"
            onClick={() => void handleDownloadBackup()}
            disabled={backupBusy}
          >
            {backupBusy ? (
              <Loader2 size={16} className="spin" aria-hidden="true" />
            ) : (
              <Download size={16} aria-hidden="true" />
            )}
            Download Full Backup (.zip)
          </button>

          <div className="settings-restore-group">
            <select
              aria-label="Backup restore mode"
              className="form-select"
              value={restoreMode}
              onChange={(e) =>
                setRestoreMode(e.target.value as 'merge' | 'replace')
              }
              disabled={backupBusy}
            >
              <option value="merge">Merge (skip existing IDs / ISBNs)</option>
              <option value="replace">Replace (overwrite local catalog)</option>
            </select>

            <input
              ref={restoreInputRef}
              type="file"
              accept=".zip,application/zip"
              className="sr-only"
              onChange={(e) => void handleRestoreFileChange(e)}
            />
            <button
              type="button"
              className="btn-secondary"
              onClick={() => restoreInputRef.current?.click()}
              disabled={backupBusy}
            >
              <Upload size={16} aria-hidden="true" />
              Restore from Backup (.zip)
            </button>
          </div>
        </div>

        {backupProgress ? (
          <div className="export-progress" role="status" aria-live="polite">
            <div className="export-progress-bar">
              <div
                className="export-progress-fill"
                style={{
                  width: `${
                    backupProgress.total > 0
                      ? Math.min(
                          100,
                          Math.round(
                            (backupProgress.done / backupProgress.total) * 100,
                          ),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            <span className="export-progress-text">
              Processing {backupProgress.done} / {backupProgress.total}…
            </span>
          </div>
        ) : null}

        {backupMessage ? (
          <p
            className={`export-status ${
              backupMessage.kind === 'error' ? 'export-status--error' : ''
            }`}
            role="status"
          >
            {backupMessage.text}
          </p>
        ) : null}

        <div className="settings-danger-zone">
          <div className="settings-danger-header">
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>Danger Zone — Clear Local Catalog</strong>
              <p>
                Permanently deletes all media items and captured photos from this
                browser&apos;s IndexedDB. Settings are preserved.
              </p>
            </div>
          </div>

          {clearConfirmStep === 0 ? (
            <button
              type="button"
              className="btn-danger-outline"
              onClick={() => setClearConfirmStep(1)}
              disabled={storageInfo.bookCount === 0 && storageInfo.mediaCount === 0}
            >
              <Trash2 size={15} aria-hidden="true" />
              Clear Local Catalog
            </button>
          ) : clearConfirmStep === 1 ? (
            <div className="settings-danger-confirm">
              <span>
                Step 1 of 2: Are you sure? This will remove{' '}
                {storageInfo.bookCount} item(s).
              </span>
              <div className="settings-danger-buttons">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setClearConfirmStep(0)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-danger-outline"
                  onClick={() => setClearConfirmStep(2)}
                >
                  Yes, Continue
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-danger-confirm">
              <span>
                Step 2 of 2: Final confirmation — this cannot be undone without
                a backup!
              </span>
              <div className="settings-danger-buttons">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setClearConfirmStep(0)}
                  disabled={clearBusy}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-danger"
                  onClick={() => void handleClearCatalog()}
                  disabled={clearBusy}
                >
                  {clearBusy ? (
                    <Loader2 size={15} className="spin" aria-hidden="true" />
                  ) : (
                    <Trash2 size={15} aria-hidden="true" />
                  )}
                  Permanently Delete All Media
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
