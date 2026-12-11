import { useEffect, useRef, useState } from 'react';
import { BookOpen, Camera, RefreshCw, Settings, Trash2 } from 'lucide-react';
import { getCatalogKind, type CatalogKind } from './types/book';
import { debugLogger, type DebugLoggerState } from './utils/debugLogger';
import { wipeAllClientDataAndReload } from './utils/freshStart';
import { TapUnlockTracker } from './utils/tapUnlock';
import { CatalogView } from './views/CatalogView';
import { ScanView } from './views/ScanView';
import { SettingsView } from './views/SettingsView';

type TabId = 'scan' | 'catalog' | 'settings';
type UpdateStatus = 'idle' | 'checking' | 'downloading' | 'ready';

interface TabConfig {
  id: TabId;
  label: string;
  kicker: string;
  heading: string;
  summary: string;
  icon: typeof Camera;
}

const TABS: TabConfig[] = [
  {
    id: 'scan',
    label: 'Scan',
    kicker: 'Intake Desk',
    heading: 'Camera & Barcode Scanner',
    summary:
      'Continuous media capture, best-shot auto-focus, barcode decoding, and on-device OCR fallback will live here.',
    icon: Camera,
  },
  {
    id: 'catalog',
    label: 'Catalog',
    kicker: 'Shelf Index',
    heading: 'Personal Library Catalog',
    summary:
      'Searchable local catalog, metadata enrichment queue, and Excel / Zip / CSV export controls will live here.',
    icon: BookOpen,
  },
  {
    id: 'settings',
    label: 'Settings',
    kicker: 'Colophon & Preferences',
    heading: 'Scanner & Storage Settings',
    summary:
      'Camera device selection, auto-capture sensitivity, enrichment providers, and local backup/restore will live here.',
    icon: Settings,
  },
];

function getInitialTab(): TabId {
  const hash = window.location.hash.replace(/^#\/?/, '');
  if (hash === 'catalog' || hash === 'settings' || hash === 'scan') {
    return hash;
  }
  return 'scan';
}

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>(getInitialTab);
  const [catalogEdit, setCatalogEdit] = useState<{ id: string; mediaType: CatalogKind } | null>(null);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [debugState, setDebugState] = useState<DebugLoggerState>(() =>
    debugLogger.getState(),
  );
  const [debugNotice, setDebugNotice] = useState<string | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>('idle');
  const tapTrackerRef = useRef(new TapUnlockTracker({ requiredTaps: 10 }));
  const noticeTimerRef = useRef<number | null>(null);
  const updateCheckInProgressRef = useRef(false);
  const updateFoundRef = useRef(false);

  const showDebugNotice = (message: string, durationMs = 3000) => {
    setDebugNotice(message);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setDebugNotice(null);
      noticeTimerRef.current = null;
    }, durationMs);
  };

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    const onHashChange = () => setActiveTab(getInitialTab());

    const onControllerChange = () => {
      if (updateCheckInProgressRef.current && updateFoundRef.current) {
        updateCheckInProgressRef.current = false;
        setUpdateStatus('ready');
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('hashchange', onHashChange);
    navigator.serviceWorker?.addEventListener('controllerchange', onControllerChange);

    const unsubscribeDebug = debugLogger.subscribe((next) => {
      setDebugState((prev) => {
        if (prev.status === 'active' && next.status === 'stopped') {
          showDebugNotice(
            next.statusReason
              ? `Live logging stopped: ${next.statusReason}`
              : 'Live logging stopped',
            4500,
          );
        }
        return next;
      });
    });

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('hashchange', onHashChange);
      navigator.serviceWorker?.removeEventListener('controllerchange', onControllerChange);
      unsubscribeDebug();
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const handleBrandTap = () => {
    if (debugState.status === 'probing') {
      return;
    }

    const result = tapTrackerRef.current.registerTap();
    if (!result.unlocked) {
      if (result.remaining <= 3) {
        showDebugNotice(
          `${result.remaining} more tap${result.remaining === 1 ? '' : 's'} to ${
            debugState.enabled ? 'disable' : 'enable'
          } developer logging`,
          1800,
        );
      }
      return;
    }

    if (debugState.enabled) {
      debugLogger.disable();
      showDebugNotice('Developer logging disabled');
      return;
    }

    showDebugNotice('Checking server for developer logging…', 2500);
    void debugLogger.enable().then((ok) => {
      if (ok) {
        showDebugNotice('Developer logging enabled — sending live logs to server', 3500);
      } else {
        const latest = debugLogger.getState();
        showDebugNotice(
          latest.statusReason
            ? `Developer logging unavailable: ${latest.statusReason}`
            : 'Developer logging unavailable on this server',
          4000,
        );
      }
    });
  };

  const handleAppUpdate = async () => {
    if (updateStatus === 'ready') {
      window.location.reload();
      return;
    }

    if (!navigator.onLine) {
      showDebugNotice('Connect to the internet to check for updates', 3500);
      return;
    }

    if (!('serviceWorker' in navigator)) {
      showDebugNotice('Updates are unavailable in this browser', 3500);
      return;
    }

    setUpdateStatus('checking');
    updateCheckInProgressRef.current = true;
    updateFoundRef.current = false;

    try {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) {
        throw new Error('No active service worker registration');
      }

      if (registration.waiting) {
        updateFoundRef.current = true;
        setUpdateStatus('ready');
        updateCheckInProgressRef.current = false;
        return;
      }

      const onUpdateFound = () => {
        updateFoundRef.current = true;
        setUpdateStatus('downloading');

        const installing = registration.installing;
        if (!installing) {
          return;
        }

        const onInstallingStateChange = () => {
          if (installing.state === 'installed') {
            if (navigator.serviceWorker.controller) {
              setUpdateStatus('ready');
              updateCheckInProgressRef.current = false;
            }
            installing.removeEventListener('statechange', onInstallingStateChange);
          } else if (installing.state === 'activated') {
            setUpdateStatus('ready');
            updateCheckInProgressRef.current = false;
            installing.removeEventListener('statechange', onInstallingStateChange);
          }
        };

        installing.addEventListener('statechange', onInstallingStateChange);
      };

      registration.addEventListener('updatefound', onUpdateFound, { once: true });
      await registration.update();

      window.setTimeout(() => {
        registration.removeEventListener('updatefound', onUpdateFound);
        if (!updateFoundRef.current) {
          updateCheckInProgressRef.current = false;
          setUpdateStatus('idle');
          showDebugNotice('This app is up to date', 3000);
        }
      }, 1200);
    } catch {
      updateCheckInProgressRef.current = false;
      updateFoundRef.current = false;
      setUpdateStatus('idle');
      showDebugNotice('Could not check for an app update', 3500);
    }
  };

  const selectTab = (tab: TabId) => {
    setActiveTab(tab);
    window.location.hash = tab;
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-inner">
          <div className="brand-group">
            <h1 className="wordmark" onClick={handleBrandTap}>
              Librarin<sub>[sic]</sub>
            </h1>
            <span className="edition-tag">Local Edition</span>
          </div>

          <div className="header-right">
            <nav className="desktop-nav" aria-label="Primary navigation">
              {TABS.map((tab) => {
                const Icon = tab.icon;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    className="nav-tab"
                    aria-current={activeTab === tab.id ? 'page' : undefined}
                    onClick={() => selectTab(tab.id)}
                  >
                    <Icon size={17} aria-hidden="true" />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </nav>

            {updateStatus === 'ready' ? (
              <button
                type="button"
                className="update-button update-button--ready"
                onClick={() => void handleAppUpdate()}
              >
                <RefreshCw size={15} aria-hidden="true" />
                <span>Reload update</span>
              </button>
            ) : (
              <button
                type="button"
                className="update-button"
                disabled={updateStatus === 'checking' || updateStatus === 'downloading'}
                onClick={() => void handleAppUpdate()}
              >
                <RefreshCw
                  size={15}
                  className={updateStatus === 'checking' || updateStatus === 'downloading' ? 'update-button__spinner' : undefined}
                  aria-hidden="true"
                />
                <span>
                  {updateStatus === 'checking'
                    ? 'Checking'
                    : updateStatus === 'downloading'
                      ? 'Downloading'
                      : 'Check update'}
                </span>
              </button>
            )}

            {debugState.enabled ? (
              <>
                <button
                  type="button"
                  className="update-button update-button--danger"
                  title="Delete all local IndexedDB data, settings, caches & service workers and reload fresh from server"
                  onClick={() => {
                    if (
                      window.confirm(
                        'Fresh start: delete ALL local media, settings, caches & service workers on this device and reload fresh from the server?',
                      )
                    ) {
                      showDebugNotice('Wiping local data & caches…', 5000);
                      void wipeAllClientDataAndReload();
                    }
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Fresh Start</span>
                </button>

                <button
                  type="button"
                  className="status-badge status-badge--debug"
                  title="Developer live logging active — click to disable"
                  onClick={() => {
                    debugLogger.disable();
                    showDebugNotice('Developer logging disabled');
                  }}
                >
                  <span className="status-dot" aria-hidden="true" />
                  DEV LOG ({debugState.sentCount})
                </button>
              </>
            ) : null}

            <span
              className={`status-badge ${isOnline ? 'status-badge--online' : 'status-badge--offline'}`}
              role="status"
              aria-live="polite"
            >
              <span className="status-dot" aria-hidden="true" />
              {isOnline ? 'Online' : 'Offline'}
            </span>
          </div>
        </div>
      </header>

      {debugNotice ? (
        <div className="debug-toast" role="status" aria-live="polite">
          {debugNotice}
        </div>
      ) : null}

      <main className={`app-main ${activeTab === 'scan' ? 'app-main--scan' : ''}`}>
        {activeTab === 'scan' ? (
          <ScanView
            active={activeTab === 'scan'}
            onViewExistingBook={(book) => {
              setCatalogEdit({ id: book.id, mediaType: getCatalogKind(book) });
              selectTab('catalog');
            }}
          />
        ) : activeTab === 'catalog' ? (
          <CatalogView
            initialEditBookId={catalogEdit?.id}
            initialMediaType={catalogEdit?.mediaType}
            onClearInitialEditBookId={() => setCatalogEdit(null)}
          />
        ) : (
          <SettingsView />
        )}
      </main>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              type="button"
              className="nav-tab"
              aria-current={activeTab === tab.id ? 'page' : undefined}
              onClick={() => selectTab(tab.id)}
            >
              <Icon size={18} aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}
