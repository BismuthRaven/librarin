import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import {
  AlertTriangle,
  Camera,
  Flashlight,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import {
  CameraAccessError,
  acquireWakeLock,
  classifyCameraError,
  getTorchSupport,
  listVideoDevices,
  releaseWakeLock,
  setTorch,
  startCameraStream,
  stopCameraStream,
} from '../camera/cameraService';
import { getSettings, saveSettings } from '../db/bookRepository';
import { logDebug } from '../utils/debugLogger';

export type FramingGuideMode = 'barcode' | 'book';

export interface CameraFeedProps {
  guideMode?: FramingGuideMode;
  statusOverlay?: ReactNode;
  onVideoReady?: (video: HTMLVideoElement | null) => void;
  videoRef?: MutableRefObject<HTMLVideoElement | null>;
  guideFrameRef?: MutableRefObject<HTMLDivElement | null>;
  active?: boolean;
  className?: string;
  hideToolbar?: boolean;
  onDevicesChange?: (devices: MediaDeviceInfo[]) => void;
  onSelectedDeviceChange?: (deviceId: string) => void;
  onTorchStateChange?: (state: { supported: boolean; enabled: boolean }) => void;
  externalDeviceId?: string;
  externalTorchToggleSeq?: number;
}

export function CameraFeed({
  guideMode = 'book',
  statusOverlay,
  onVideoReady,
  videoRef: externalVideoRef,
  guideFrameRef,
  active = true,
  className,
  hideToolbar = false,
  onDevicesChange,
  onSelectedDeviceChange,
  onTorchStateChange,
  externalDeviceId,
  externalTorchToggleSeq,
}: CameraFeedProps) {
  const internalVideoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);
  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);

  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchEnabled, setTorchEnabled] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<CameraAccessError | null>(null);

  const setVideoElement = useCallback(
    (node: HTMLVideoElement | null) => {
      internalVideoRef.current = node;
      if (externalVideoRef) {
        externalVideoRef.current = node;
      }
    },
    [externalVideoRef],
  );

  const teardownStream = useCallback(() => {
    if (streamRef.current) {
      stopCameraStream(streamRef.current);
      streamRef.current = null;
    }
    if (internalVideoRef.current) {
      internalVideoRef.current.srcObject = null;
    }
    setTorchSupported(false);
    setTorchEnabled(false);
    onTorchStateChange?.({ supported: false, enabled: false });
    onVideoReady?.(null);
  }, [onTorchStateChange, onVideoReady]);

  const refreshDevices = useCallback(async () => {
    try {
      const videoDevices = await listVideoDevices();
      if (mountedRef.current) {
        setDevices(videoDevices);
        onDevicesChange?.(videoDevices);
      }
      return videoDevices;
    } catch {
      return [];
    }
  }, [onDevicesChange]);

  const openCamera = useCallback(
    async (deviceId?: string) => {
      const seq = ++requestSeqRef.current;
      setIsLoading(true);
      setError(null);

      // Stop any active tracks before opening a new stream so hardware lights/locks release cleanly.
      teardownStream();

      try {
        const stream = await startCameraStream(deviceId || undefined);

        if (!mountedRef.current || seq !== requestSeqRef.current) {
          stopCameraStream(stream);
          return;
        }

        streamRef.current = stream;

        const videoEl = internalVideoRef.current;
        if (videoEl) {
          videoEl.srcObject = stream;
          try {
            await videoEl.play();
          } catch {
            // AutoPlay may resolve via the autoPlay attribute once metadata loads.
          }
        }

        // Re-enumerate after getUserMedia succeeds (Safari/macOS hides device labels before permission).
        const videoDevices = await refreshDevices();
        if (!mountedRef.current || seq !== requestSeqRef.current) {
          return;
        }

        const videoTrack = stream.getVideoTracks()[0];
        const activeTrackSettings = videoTrack?.getSettings();
        const activeTrackCaps =
          typeof videoTrack?.getCapabilities === 'function'
            ? (videoTrack.getCapabilities() as MediaTrackCapabilities & {
                focusMode?: string[];
                torch?: boolean;
              })
            : undefined;
        const activeTrackDeviceId = activeTrackSettings?.deviceId ?? '';
        const resolvedDeviceId =
          activeTrackDeviceId || deviceId || videoDevices[0]?.deviceId || '';
        setSelectedDeviceId(resolvedDeviceId);
        onSelectedDeviceChange?.(resolvedDeviceId);

        const hasTorch = getTorchSupport(stream);
        setTorchSupported(hasTorch);
        setTorchEnabled(false);
        onTorchStateChange?.({ supported: hasTorch, enabled: false });

        logDebug('info', 'camera', 'Camera stream started', {
          deviceId: resolvedDeviceId,
          width: activeTrackSettings?.width,
          height: activeTrackSettings?.height,
          frameRate: activeTrackSettings?.frameRate,
          facingMode: activeTrackSettings?.facingMode,
          focusMode: (activeTrackSettings as { focusMode?: string } | undefined)?.focusMode,
          supportedFocusModes: activeTrackCaps?.focusMode,
          torchSupported: hasTorch,
          deviceCount: videoDevices.length,
        });

        if (!wakeLockRef.current) {
          wakeLockRef.current = await acquireWakeLock();
        }

        if (videoEl) {
          onVideoReady?.(videoEl);
        }
      } catch (err) {
        if (mountedRef.current && seq === requestSeqRef.current) {
          const classified = classifyCameraError(err);
          logDebug('error', 'camera', 'Camera open failed', {
            code: classified.code,
            message: classified.message,
          });
          setError(classified);
        }
      } finally {
        if (mountedRef.current && seq === requestSeqRef.current) {
          setIsLoading(false);
        }
      }
    },
    [onVideoReady, refreshDevices, teardownStream],
  );

  useEffect(() => {
    mountedRef.current = true;

    if (!active) {
      teardownStream();
      void releaseWakeLock(wakeLockRef.current);
      wakeLockRef.current = null;
      return;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setError(
        new CameraAccessError(
          'insecure-context',
          'Camera access requires HTTPS or localhost. Open this app over HTTPS to use the camera.',
        ),
      );
      return;
    }

    let cancelled = false;

    void (async () => {
      let savedDeviceId: string | undefined;
      try {
        const settings = await getSettings();
        savedDeviceId = settings.cameraDeviceId;
      } catch {
        savedDeviceId = undefined;
      }
      if (!cancelled) {
        await openCamera(savedDeviceId);
      }
    })();

    const mediaDevices =
      typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const handleDeviceChange = () => {
      void refreshDevices();
    };
    mediaDevices?.addEventListener?.('devicechange', handleDeviceChange);

    return () => {
      cancelled = true;
      mountedRef.current = false;
      requestSeqRef.current += 1;
      mediaDevices?.removeEventListener?.('devicechange', handleDeviceChange);
      teardownStream();
      void releaseWakeLock(wakeLockRef.current);
      wakeLockRef.current = null;
    };
  }, [active, openCamera, refreshDevices, teardownStream]);

  const handleDeviceChange = async (nextDeviceId: string) => {
    setSelectedDeviceId(nextDeviceId);
    try {
      await saveSettings({ cameraDeviceId: nextDeviceId || undefined });
    } catch {
      // Non-fatal if settings persistence fails.
    }
    await openCamera(nextDeviceId || undefined);
  };

  const handleToggleTorch = useCallback(async () => {
    const nextState = !torchEnabled;
    const applied = await setTorch(streamRef.current, nextState);
    if (applied) {
      setTorchEnabled(nextState);
      onTorchStateChange?.({ supported: torchSupported, enabled: nextState });
    }
  }, [onTorchStateChange, torchEnabled, torchSupported]);

  const prevTorchSeqRef = useRef(externalTorchToggleSeq ?? 0);
  useEffect(() => {
    if (
      externalTorchToggleSeq !== undefined &&
      externalTorchToggleSeq !== prevTorchSeqRef.current
    ) {
      prevTorchSeqRef.current = externalTorchToggleSeq;
      void handleToggleTorch();
    }
  }, [externalTorchToggleSeq, handleToggleTorch]);

  const prevExternalDeviceRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (
      externalDeviceId !== undefined &&
      externalDeviceId !== prevExternalDeviceRef.current
    ) {
      prevExternalDeviceRef.current = externalDeviceId;
      if (externalDeviceId && externalDeviceId !== selectedDeviceId) {
        void handleDeviceChange(externalDeviceId);
      }
    }
  }, [externalDeviceId]);

  const handleRetry = () => {
    void openCamera(selectedDeviceId || undefined);
  };

  const formatDeviceLabel = (device: MediaDeviceInfo, index: number) => {
    const label = device.label?.trim();
    if (label) return label;
    return `Camera ${index + 1}`;
  };

  return (
    <div className={`camera-feed ${className ?? ''}`.trim()}>
      {!hideToolbar && (
        <div className="camera-toolbar">
          <div className="camera-selector-wrap">
            <Camera size={16} aria-hidden="true" className="camera-toolbar-icon" />
            <label htmlFor="camera-device-select" className="sr-only">
              Select camera
            </label>
            <select
              id="camera-device-select"
              className="camera-select"
              value={selectedDeviceId}
              onChange={(e) => void handleDeviceChange(e.target.value)}
              disabled={devices.length === 0 || isLoading}
            >
              {devices.length === 0 ? (
                <option value="">No cameras detected</option>
              ) : (
                devices.map((device, index) => (
                  <option key={device.deviceId || index} value={device.deviceId}>
                    {formatDeviceLabel(device, index)}
                  </option>
                ))
              )}
            </select>
          </div>

          {torchSupported && (
            <button
              type="button"
              className={`camera-torch-btn ${torchEnabled ? 'is-active' : ''}`}
              onClick={() => void handleToggleTorch()}
              aria-pressed={torchEnabled}
              title={torchEnabled ? 'Turn off flashlight' : 'Turn on flashlight'}
            >
              <Flashlight size={16} aria-hidden="true" />
              <span>{torchEnabled ? 'Flash On' : 'Flash'}</span>
            </button>
          )}
        </div>
      )}

      <div className="camera-viewport">
        <video
          ref={setVideoElement}
          className="camera-video"
          autoPlay
          playsInline
          muted
        />

        {!error && (
          <div
            className={`camera-guide camera-guide--${guideMode}`}
            aria-hidden="true"
          >
            <div ref={guideFrameRef} className="camera-guide-frame">
              <span className="camera-corner camera-corner--tl" />
              <span className="camera-corner camera-corner--tr" />
              <span className="camera-corner camera-corner--bl" />
              <span className="camera-corner camera-corner--br" />
            </div>
          </div>
        )}

        {statusOverlay && !error && (
          <div className="camera-status-slot">{statusOverlay}</div>
        )}

        {isLoading && !error && (
          <div className="camera-overlay-message" role="status">
            <span>Starting camera…</span>
          </div>
        )}

        {error && (
          <div className="camera-error-state" role="alert">
            {error.code === 'insecure-context' ? (
              <ShieldAlert size={30} aria-hidden="true" className="camera-error-icon" />
            ) : (
              <AlertTriangle size={30} aria-hidden="true" className="camera-error-icon" />
            )}
            <h3 className="camera-error-title">
              {error.code === 'insecure-context'
                ? 'Secure Connection Required'
                : error.code === 'permission-denied'
                  ? 'Camera Permission Needed'
                  : error.code === 'not-found'
                    ? 'No Camera Found'
                    : 'Camera Unavailable'}
            </h3>
            <p className="camera-error-text">{error.message}</p>
            {error.code !== 'insecure-context' && error.code !== 'unsupported' && (
              <button
                type="button"
                className="camera-retry-btn"
                onClick={handleRetry}
              >
                <RefreshCw size={15} aria-hidden="true" />
                <span>Try Again</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
