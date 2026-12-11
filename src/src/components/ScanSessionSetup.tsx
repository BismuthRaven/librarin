import {
  useEffect,
  useMemo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  Camera,
  ChevronDown,
  ChevronUp,
  Loader2,
  MapPin,
  Play,
  RefreshCw,
  Sliders,
  Sparkles,
  Tag,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { listVideoDevices } from '../camera/cameraService';
import type { CatalogKind } from '../types/book';
import {
  MAX_SHOT_INTERVAL_SECONDS,
  MIN_SHOT_INTERVAL_SECONDS,
  clampMinShotIntervalSeconds,
  type AppSettings,
  type ScanStageConfig,
  type ScanStageId,
} from '../types/settings';
import { ScanFlowControl } from './ScanFlowControl';

export interface ScanSessionSetupProps {
  settings: AppSettings;
  booksSavedInSession: number;
  mediaType: CatalogKind;
  onMediaTypeChange: (mediaType: CatalogKind) => void;
  isStarting: boolean;
  startupStatus?: string | null;
  onUpdateSettings: (patch: Partial<AppSettings>) => void;
  onUpdateScanFlow: (nextFlow: ScanStageConfig[]) => void;
  onStartSession: () => void;
}

const STAGE_SHORT_NAMES: Record<ScanStageId, string> = {
  barcode: 'Barcode',
  cover: 'Cover',
  blurb: 'Back',
  info_page: 'Copyright',
};

export function ScanSessionSetup({
  settings,
  booksSavedInSession,
  mediaType,
  onMediaTypeChange,
  isStarting,
  startupStatus,
  onUpdateSettings,
  onUpdateScanFlow,
  onStartSession,
}: ScanSessionSetupProps) {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [tuningExpanded, setTuningExpanded] = useState(true);
  const [tagDraft, setTagDraft] = useState('');

  const refreshDevices = async () => {
    setDevicesLoading(true);
    try {
      const list = await listVideoDevices();
      setDevices(list);
    } catch {
      setDevices([]);
    } finally {
      setDevicesLoading(false);
    }
  };

  useEffect(() => {
    void refreshDevices();
  }, []);

  const enabledStages = useMemo(
    () => settings.scanFlow.filter((s) => s.enabled),
    [settings.scanFlow],
  );

  const flowSummary = useMemo(() => {
    if (enabledStages.length === 0) {
      return 'Quick Review only (no camera stages)';
    }
    return enabledStages.map((s) => STAGE_SHORT_NAMES[s.id]).join(' → ');
  }, [enabledStages]);

  const handleAddTag = () => {
    const clean = tagDraft.trim();
    if (!clean) return;
    if (
      settings.stickyTags.some((t) => t.toLowerCase() === clean.toLowerCase())
    ) {
      setTagDraft('');
      return;
    }
    const nextTags = [...settings.stickyTags, clean];
    setTagDraft('');
    onUpdateSettings({ stickyTags: nextTags });
  };

  const handleRemoveTag = (tagToRemove: string) => {
    onUpdateSettings({
      stickyTags: settings.stickyTags.filter((t) => t !== tagToRemove),
    });
  };

  const handleTagKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      handleAddTag();
    }
  };

  const firstEnabledStage = enabledStages[0]?.id ?? 'review';
  const isMusic = mediaType === 'music';

  return (
    <section
      className="scan-setup-shell"
      aria-labelledby="scan-setup-heading"
    >
      <div className="scan-setup-card editorial-panel">
        <header className="scan-setup-header">
          <div>
            <p className="panel-kicker">
              {booksSavedInSession > 0
                ? `Session Paused · ${booksSavedInSession} Saved`
                : 'Pre-Session Setup'}
            </p>
            <h2 id="scan-setup-heading" className="panel-title">
              Ready to Scan
            </h2>
          </div>

          <button
            type="button"
            className="btn-go-session"
            onClick={onStartSession}
            disabled={isStarting}
          >
            {isStarting ? (
              <>
                <Loader2 size={18} aria-hidden="true" className="spin-icon" />
                <span>Starting…</span>
              </>
            ) : (
              <>
                <Play size={18} aria-hidden="true" />
                <span>{booksSavedInSession > 0 ? 'Resume' : 'GO!'}</span>
              </>
            )}
          </button>
        </header>

        <p className="scan-setup-subtitle">
          {startupStatus ? (
            <span className="scan-setup-status" role="status" aria-live="polite">
              {startupStatus}
            </span>
          ) : (
            'Confirm your preferences and click "GO" to start scanning.'
          )}
        </p>

        <div className="scan-setup-section">
          <span id="setup-media-type-label" className="scan-options-label">Media type</span>
          <div className="scan-setup-chips" role="group" aria-labelledby="setup-media-type-label">
            <button
              type="button"
              className={`scan-chip-btn ${mediaType === 'books' ? 'is-active' : ''}`}
              aria-pressed={mediaType === 'books'}
              disabled={isStarting}
              onClick={() => onMediaTypeChange('books')}
            >
              Literature
            </button>
            <button
              type="button"
              className={`scan-chip-btn ${mediaType === 'music' ? 'is-active' : ''}`}
              aria-pressed={mediaType === 'music'}
              disabled={isStarting}
              onClick={() => onMediaTypeChange('music')}
            >
              Audio
            </button>
          </div>
        </div>

        {/* 1. Scan Flow Order & Stage Toggles */}
        <div className="scan-setup-section">
          {!isMusic && (
            <ScanFlowControl
              flow={settings.scanFlow}
              currentStep={firstEnabledStage}
              onChange={onUpdateScanFlow}
            />
          )}
          <p className="scan-setup-flow-summary">
            Active sequence:{' '}
            <strong>{isMusic ? 'Barcode (optional) → Front artwork → Manual review' : flowSummary}</strong>
          </p>
        </div>

        {/* 2. Quick Toggles & Camera */}
        <div className="scan-setup-section scan-setup-quick-row">
          <div className="scan-setup-chips">
            <button
              type="button"
              className={`scan-chip-btn ${
                settings.autoCaptureEnabled ? 'is-active' : ''
              }`}
              onClick={() =>
                onUpdateSettings({
                  autoCaptureEnabled: !settings.autoCaptureEnabled,
                })
              }
              aria-pressed={settings.autoCaptureEnabled}
              disabled={isStarting}
            >
              <Sparkles size={15} aria-hidden="true" />
              <span>
                {settings.autoCaptureEnabled ? 'Auto-Shot On' : 'Manual Only'}
              </span>
            </button>

            <button
              type="button"
              className={`scan-chip-btn ${
                settings.audioChime ? 'is-active' : ''
              }`}
              onClick={() =>
                onUpdateSettings({ audioChime: !settings.audioChime })
              }
              aria-pressed={settings.audioChime}
              disabled={isStarting}
            >
              {settings.audioChime ? (
                <Volume2 size={15} aria-hidden="true" />
              ) : (
                <VolumeX size={15} aria-hidden="true" />
              )}
              <span>{settings.audioChime ? 'Chime On' : 'Muted'}</span>
            </button>
          </div>

          <div className="scan-setup-camera-field">
            <label htmlFor="setup-camera-select" className="scan-options-label">
              <Camera size={13} aria-hidden="true" /> Camera
            </label>
            <div className="settings-inline-control">
              <select
                id="setup-camera-select"
                className="form-select"
                value={settings.cameraDeviceId ?? ''}
                onChange={(e) =>
                  onUpdateSettings({
                    cameraDeviceId: e.target.value || undefined,
                  })
                }
                disabled={isStarting}
              >
                <option value="">Auto (Prefer Back / Environment)</option>
                {devices.map((device, index) => (
                  <option
                    key={device.deviceId || index}
                    value={device.deviceId}
                  >
                    {device.label?.trim() || `Camera ${index + 1}`}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={() => void refreshDevices()}
                disabled={devicesLoading || isStarting}
                title="Refresh camera list"
                aria-label="Refresh camera list"
              >
                <RefreshCw
                  size={14}
                  className={devicesLoading ? 'spin-icon' : undefined}
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>

        {/* 3. Timings & Sensitivity Review */}
        <div className="scan-setup-section scan-setup-tuning">
          <button
            type="button"
            className="scan-setup-tuning-toggle"
            onClick={() => setTuningExpanded((v) => !v)}
            aria-expanded={tuningExpanded}
          >
            <span className="scan-setup-tuning-title">
              <Sliders size={15} aria-hidden="true" />
              <span>Timings &amp; Sensitivity</span>
            </span>
            <span className="scan-setup-tuning-summary">
              Shot gap {settings.minShotIntervalSeconds}s · Sharpness{' '}
              {settings.sharpnessThreshold} · Hold {settings.holdDurationMs}ms ·{' '}
              Auto-save{' '}
              {!isMusic && settings.autoAdvanceSeconds > 0
                ? `${settings.autoAdvanceSeconds}s`
                : 'Off'}
              {tuningExpanded ? (
                <ChevronUp size={15} aria-hidden="true" />
              ) : (
                <ChevronDown size={15} aria-hidden="true" />
              )}
            </span>
          </button>

          {tuningExpanded && (
            <div className="scan-setup-tuning-grid">
              <div className="form-field">
                <label htmlFor="setup-min-shot-interval">
                  Min Time Between Shots:{' '}
                  <strong className="mono">
                    {settings.minShotIntervalSeconds}s
                  </strong>
                </label>
                <input
                  id="setup-min-shot-interval"
                  type="range"
                  min={MIN_SHOT_INTERVAL_SECONDS}
                  max={MAX_SHOT_INTERVAL_SECONDS}
                  step={1}
                  value={settings.minShotIntervalSeconds}
                  disabled={isStarting}
                  onChange={(e) =>
                    onUpdateSettings({
                      minShotIntervalSeconds: clampMinShotIntervalSeconds(
                        Number(e.target.value),
                      ),
                    })
                  }
                />
                <span className="settings-hint">
                  Minimum wait after each picture before auto-capture can snap
                  the next ({MIN_SHOT_INTERVAL_SECONDS}s–
                  {MAX_SHOT_INTERVAL_SECONDS}s).
                </span>
              </div>

              <div className="form-field">
                <label htmlFor="setup-sharpness">
                  Sharpness Threshold:{' '}
                  <strong className="mono">{settings.sharpnessThreshold}</strong>
                </label>
                <input
                  id="setup-sharpness"
                  type="range"
                  min={40}
                  max={250}
                  step={5}
                  value={settings.sharpnessThreshold}
                  disabled={isStarting}
                  onChange={(e) =>
                    onUpdateSettings({
                      sharpnessThreshold: Number(e.target.value),
                    })
                  }
                />
                <span className="settings-hint">
                  Lower captures faster in dim light; higher waits for crisper
                  focus.
                </span>
              </div>

              <div className="form-field">
                <label htmlFor="setup-hold-ms">
                  Hold-Steady Duration:{' '}
                  <strong className="mono">{settings.holdDurationMs} ms</strong>
                </label>
                <input
                  id="setup-hold-ms"
                  type="range"
                  min={200}
                  max={1500}
                  step={50}
                  value={settings.holdDurationMs}
                  disabled={isStarting}
                  onChange={(e) =>
                    onUpdateSettings({
                      holdDurationMs: Number(e.target.value),
                    })
                  }
                />
                <span className="settings-hint">
                  How long the item must stay steady before auto-capture fires.
                </span>
              </div>

              {!isMusic && (
                <div className="form-field">
                  <label htmlFor="setup-auto-advance">
                    Review Auto-Advance:{' '}
                    <strong className="mono">
                      {settings.autoAdvanceSeconds === 0
                        ? 'Manual'
                        : `${settings.autoAdvanceSeconds}s`}
                    </strong>
                  </label>
                  <input
                    id="setup-auto-advance"
                    type="range"
                    min={0}
                    max={30}
                    step={1}
                    value={settings.autoAdvanceSeconds}
                    disabled={isStarting}
                    onChange={(e) =>
                      onUpdateSettings({
                        autoAdvanceSeconds: Number(e.target.value),
                      })
                    }
                  />
                  <span className="settings-hint">
                    Seconds before Quick Review auto-saves &amp; starts the next
                    item (0 = manual).
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Sticky Session Defaults */}
        <div className="scan-setup-section scan-setup-defaults">
          <span className="scan-options-label">Sticky Session Defaults</span>
          <div className="scan-setup-defaults-grid">
            <div className="session-location-row">
              <MapPin size={15} aria-hidden="true" className="field-icon" />
              <label htmlFor="setup-sticky-location" className="sr-only">
                Sticky Shelf / Location
              </label>
              <input
                id="setup-sticky-location"
                type="text"
                className="form-input form-input--compact"
                placeholder="Shelf / Location (e.g. Living Room Shelf 2)"
                value={settings.stickyLocation ?? ''}
                disabled={isStarting}
                onChange={(e) =>
                  onUpdateSettings({
                    stickyLocation: e.target.value || undefined,
                  })
                }
              />
            </div>

            <div className="session-tags-row">
              <Tag size={15} aria-hidden="true" className="field-icon" />
              <div className="tags-chip-list">
                {settings.stickyTags.map((tag) => (
                  <span key={tag} className="tag-chip">
                    {tag}
                    <button
                      type="button"
                      className="tag-chip-remove"
                      onClick={() => handleRemoveTag(tag)}
                      disabled={isStarting}
                      aria-label={`Remove sticky tag ${tag}`}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                <input
                  type="text"
                  className="tag-inline-input"
                  placeholder="+ Sticky tag…"
                  value={tagDraft}
                  disabled={isStarting}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={handleTagKeyDown}
                  onBlur={handleAddTag}
                  aria-label="Add sticky session tag"
                />
              </div>
            </div>
          </div>
        </div>

        <footer className="scan-setup-footer">
          <button
            type="button"
            className="btn-go-session btn-go-session--wide"
            onClick={onStartSession}
            disabled={isStarting}
          >
            {isStarting ? (
              <>
                <Loader2 size={18} aria-hidden="true" className="spin-icon" />
                <span>{startupStatus || 'Preparing session…'}</span>
              </>
            ) : (
              <>
                <Play size={18} aria-hidden="true" />
                <span>
                  {booksSavedInSession > 0
                    ? 'Resume Scanning Session'
                    : 'GO! Start Scanning'}
                </span>
              </>
            )}
          </button>
        </footer>
      </div>
    </section>
  );
}
