import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertCircle,
  BookOpen,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  CopyPlus,
  Crosshair,
  ExternalLink,
  FileText,
  Flashlight,
  Images,
  Loader2,
  MapPin,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  Square,
  Tag,
  X,
} from 'lucide-react';
import { BarcodeClient } from '../barcode/barcodeClient';
import {
  captureBestStillFrame,
  isImageCaptureSupported,
} from '../camera/cameraService';
import {
  clampPixelRect,
  computeGuideCropRect,
  STEP_ROI_PADDING,
  type GuideCropResult,
  type PixelRect,
} from '../camera/roiGeometry';
import { CameraFeed, type FramingGuideMode } from '../components/CameraFeed';
import { ScanSessionSetup } from '../components/ScanSessionSetup';
import { TiltBullseye } from '../components/TiltBullseye';
import { getSettings, saveSettings } from '../db/bookRepository';
import { enrichBook } from '../enrichment/enrichmentService';
import { cleanBlurbText, parseCopyrightPage } from '../ocr/infoPageParser';
import {
  initOcrService,
  recognizeText,
  type OcrRecognitionResult,
} from '../ocr/ocrService';
import { fuseOcrResults } from '../ocr/textFusion';
import { audioFeedback } from '../scan/audioFeedback';
import { resolveAutoAdvanceState } from '../scan/autoAdvance';
import {
  buildScanSessionConfig,
  type ScanSessionConfig,
  type ScanSessionPhase,
} from '../scan/scanSession';
import {
  computeShotCooldownDeadline,
  getShotCooldownRemainingMs,
} from '../scan/shotCooldown';
import {
  ScanStateMachine,
  getStepProgressInfo,
  isEditableElementFocused,
  type BarcodeDecodedContext,
  type BarcodeEnrichmentResult,
  type OcrRequestContext,
  type OcrResultPayload,
  type ScanHooks,
  type ScanWorkflowState,
} from '../scan/scanStateMachine';
import {
  MUSIC_FORMATS,
  type BookCondition,
  type BookFormat,
  type BookRecord,
  type MusicFormat,
} from '../types/book';
import {
  DEFAULT_SETTINGS,
  clampMinShotIntervalSeconds,
  type AppSettings,
  type ScanStageConfig,
  type ScanStageId,
} from '../types/settings';
import { extractIsbnsFromText } from '../utils/isbn';
import { isDebugLoggingEnabled, logDebug } from '../utils/debugLogger';
import { VisionTelemetryAggregator } from '../utils/visionTelemetry';
import type { CaptureLimitingReason } from '../vision/bestShotController';
import {
  applyScannyFilter,
  enhanceColorCover,
  prepareOcrImage,
} from '../vision/filters';
import {
  INITIAL_IMU_SNAPSHOT,
  ImuService,
  type ImuSnapshot,
} from '../vision/imuService';
import { toGrayscale } from '../vision/metrics';
import {
  WakefulGate,
  computeInnerCenterRect,
  computeProbeDimensions,
  extractCenterGrayscaleProbe,
  type WakeState,
} from '../vision/wakefulGate';
import {
  bitmapToImageData,
  snapshotVideoBitmap,
  ZslFrameBuffer,
} from '../vision/zslBuffer';
import { VisionClient } from '../workers/visionClient';

export interface ScanViewProps {
  active?: boolean;
  hooks?: ScanHooks;
  onViewExistingBook?: (book: BookRecord) => void;
}

const BOOK_FORMATS: BookFormat[] = [
  'Paperback',
  'Hardcover',
  'Mass Market',
  'Board Book',
  'Comic/Graphic',
  'Other',
];

const BOOK_CONDITIONS: BookCondition[] = [
  'New',
  'Like New',
  'Very Good',
  'Good',
  'Acceptable',
  'Worn',
];

interface LiveVisionMetrics {
  sharpness: number;
  motion: number;
  isSteady: boolean;
  holdProgress: number;
  captureConfidence: number;
  hasGlare: boolean;
  isLowLight: boolean;
  limitingReason: CaptureLimitingReason;
  waitingForNextSubject: boolean;
}

const INITIAL_METRICS: LiveVisionMetrics = {
  sharpness: 0,
  motion: 0,
  isSteady: false,
  holdProgress: 0,
  captureConfidence: 0,
  hasGlare: false,
  isLowLight: false,
  limitingReason: 'moving',
  waitingForNextSubject: false,
};

const SCENE_CHANGE_DHASH_THRESHOLD = 10;
const VISION_PROXY_MAX_DIM = 320;
const BARCODE_PROXY_MAX_DIM = 1280;
const STILL_CAPTURE_MAX_DIM = 2400;
const IDLE_TICK_INTERVAL_MS = 220;
const LOCKING_TICK_INTERVAL_MS = 130;
const BARCODE_TICK_INTERVAL_MS = 140;
const PROBE_MAX_DIM = 64;
const DOZE_TICK_INTERVAL_MS = 500;
const CALIBRATION_TICK_INTERVAL_MS = 100;
const IMU_BUMP_INVALIDATE_DEG = 5;
const IMU_BUMP_GYRO_RAD_S = 0.35;
const IMU_BUMP_SUSTAINED_SAMPLES = 3;
const GLARE_RECOVERY_CONFIDENCE_THRESHOLD = 65;
const GLARE_RECOVERY_MIN_CHARS = 18;

interface GlareRecoveryPrompt {
  draftId: string;
  target: 'blurb' | 'info_page';
  shot1Result?: OcrRecognitionResult;
  reason: 'glare' | 'low-confidence';
  capturingSecondShot?: boolean;
}

function resolveStepCrop(
  video: HTMLVideoElement,
  guideEl: HTMLDivElement | null,
  step: ScanStageId,
): GuideCropResult {
  const videoRect = video.getBoundingClientRect();
  const guideRect = guideEl?.getBoundingClientRect() ?? null;
  const fallbackMode: FramingGuideMode = step === 'barcode' ? 'barcode' : 'book';
  return computeGuideCropRect(
    videoRect,
    guideRect,
    video.videoWidth,
    video.videoHeight,
    STEP_ROI_PADDING[step],
    fallbackMode,
  );
}

function grabVideoFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  maxDim = 1600,
  cropRect?: PixelRect,
): ImageData | null {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh || video.readyState < 2) {
    return null;
  }

  const crop = cropRect ? clampPixelRect(cropRect, vw, vh) : null;
  const srcW = crop ? crop.width : vw;
  const srcH = crop ? crop.height : vh;

  const scale = Math.max(srcW, srcH) > maxDim ? maxDim / Math.max(srcW, srcH) : 1;
  const targetWidth = Math.max(1, Math.round(srcW * scale));
  const targetHeight = Math.max(1, Math.round(srcH * scale));

  if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
    canvas.width = targetWidth;
    canvas.height = targetHeight;
  }

  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;

  if (crop) {
    ctx.drawImage(
      video,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      targetWidth,
      targetHeight,
    );
  } else {
    ctx.drawImage(video, 0, 0, targetWidth, targetHeight);
  }
  return ctx.getImageData(0, 0, targetWidth, targetHeight);
}

function useBlobUrl(blob?: Blob): string | undefined {
  const [url, setUrl] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!blob) {
      setUrl(undefined);
      return;
    }
    const created = URL.createObjectURL(blob);
    setUrl(created);
    return () => {
      URL.revokeObjectURL(created);
    };
  }, [blob]);

  return url;
}

function buildOcrPayloadFromResult(
  target: 'blurb' | 'info_page',
  result: OcrRecognitionResult,
): OcrResultPayload {
  const rawTrimmed = result.text.trim();
  if (target === 'blurb') {
    const cleaned = cleanBlurbText(rawTrimmed);
    return {
      ocrRawText: rawTrimmed || undefined,
      fields: cleaned ? { description: cleaned } : undefined,
    };
  }
  const parsedFields = parseCopyrightPage(rawTrimmed);
  return {
    ocrRawText: rawTrimmed || undefined,
    fields: parsedFields,
  };
}

async function runDefaultOcr(
  ctx: OcrRequestContext,
  onRecognized?: (
    target: 'blurb' | 'info_page',
    draftId: string,
    result: OcrRecognitionResult,
  ) => void,
): Promise<OcrResultPayload> {
  const startedAt = performance.now();
  const result = await recognizeText(ctx.image);
  const rawTrimmed = result.text.trim();

  onRecognized?.(ctx.target, ctx.draft.id, result);

  if (ctx.target === 'blurb') {
    const cleaned = cleanBlurbText(rawTrimmed);
    logDebug('info', 'ocr', 'OCR completed for blurb', {
      durationMs: Math.round(performance.now() - startedAt),
      confidence: Math.round(result.confidence),
      chars: rawTrimmed.length,
      cleanedChars: cleaned.length,
      imageBytes: ctx.image.size,
      preview: cleaned.slice(0, 120) || undefined,
    });
    return {
      ocrRawText: rawTrimmed || undefined,
      fields: cleaned ? { description: cleaned } : undefined,
    };
  }

  const parsedFields = parseCopyrightPage(rawTrimmed);
  logDebug('info', 'ocr', 'OCR completed for info_page', {
    durationMs: Math.round(performance.now() - startedAt),
    confidence: Math.round(result.confidence),
    chars: rawTrimmed.length,
    imageBytes: ctx.image.size,
    extractedKeys: Object.keys(parsedFields),
  });
  return {
    ocrRawText: rawTrimmed || undefined,
    fields: parsedFields,
  };
}

export function ScanView({
  active = true,
  hooks,
  onViewExistingBook,
}: ScanViewProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const guideFrameRef = useRef<HTMLDivElement | null>(null);
  const sampleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const probeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fullResCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const zslBufferRef = useRef<ZslFrameBuffer | null>(null);
  if (!zslBufferRef.current) {
    zslBufferRef.current = new ZslFrameBuffer(4);
  }
  const wakefulGateRef = useRef<WakefulGate | null>(null);
  if (!wakefulGateRef.current) {
    wakefulGateRef.current = new WakefulGate();
  }
  const visionClientRef = useRef<VisionClient | null>(null);
  const barcodeClientRef = useRef<BarcodeClient | null>(null);
  const captureBusyRef = useRef(false);
  const stepEnteredAtRef = useRef<number>(Date.now());
  const waitingForNextSubjectRef = useRef(false);
  const calibrationImuBaselineRef = useRef<{
    tiltDeg: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const gyroBumpCountRef = useRef(0);
  const activeDeviceIdRef = useRef<string | null>(null);
  const visionTelemetryRef = useRef<VisionTelemetryAggregator | null>(null);
  if (!visionTelemetryRef.current) {
    visionTelemetryRef.current = new VisionTelemetryAggregator(logDebug, 2000);
  }

  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [sessionPhase, setSessionPhase] = useState<ScanSessionPhase>('setup');
  const [sessionConfig, setSessionConfig] = useState<ScanSessionConfig | null>(
    null,
  );
  const [startupStatus, setStartupStatus] = useState<string | null>(null);
  const sessionSeqRef = useRef(0);

  const [metrics, setMetrics] = useState<LiveVisionMetrics>(INITIAL_METRICS);
  const [imu, setImu] = useState<ImuSnapshot>(INITIAL_IMU_SNAPSHOT);
  const imuServiceRef = useRef<ImuService | null>(null);
  const imuRef = useRef<ImuSnapshot>(INITIAL_IMU_SNAPSHOT);
  imuRef.current = imu;
  const [flashActive, setFlashActive] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [mobileSheetExpanded, setMobileSheetExpanded] = useState(false);
  const [carouselOpen, setCarouselOpen] = useState(false);
  const [optionsDrawerOpen, setOptionsDrawerOpen] = useState(false);
  const [wakeState, setWakeState] = useState<WakeState>('active');
  const [calibrationState, setCalibrationState] = useState<
    'idle' | 'calibrating' | 'calibrated'
  >('idle');
  const [isEmptyBackground, setIsEmptyBackground] = useState(false);
  const [torchState, setTorchState] = useState({ supported: false, enabled: false });
  const [torchToggleSeq, setTorchToggleSeq] = useState(0);
  const [glarePrompt, setGlarePrompt] = useState<GlareRecoveryPrompt | null>(
    null,
  );
  const lastShotOcrRef = useRef<
    Map<string, { target: 'blurb' | 'info_page'; result: OcrRecognitionResult }>
  >(new Map());

  const [countdownRemaining, setCountdownRemaining] = useState<number | null>(
    null,
  );
  const [countdownPaused, setCountdownPaused] = useState(false);
  const countdownPausedRef = useRef(false);
  countdownPausedRef.current = countdownPaused;

  const shotCooldownUntilRef = useRef<number | null>(null);
  const lastArmedStepKeyRef = useRef<string | null>(null);
  const capturingWithSceneChangeRef = useRef(false);

  const [tagDraft, setTagDraft] = useState('');
  const [authorsInput, setAuthorsInput] = useState('');

  const autoCaptureEnabled =
    sessionConfig?.autoCaptureEnabled ?? settings.autoCaptureEnabled;
  const activeSharpnessThreshold =
    sessionConfig?.sharpnessThreshold ?? settings.sharpnessThreshold;
  const activeMinShotIntervalSeconds = clampMinShotIntervalSeconds(
    sessionConfig?.minShotIntervalSeconds ?? settings.minShotIntervalSeconds,
  );
  const activeMinShotIntervalMs = activeMinShotIntervalSeconds * 1000;

  const defaultBarcodeHandler = useCallback(
    async (ctx: BarcodeDecodedContext): Promise<BarcodeEnrichmentResult> => {
      const startedAt = performance.now();
      const bookToEnrich: BookRecord = {
        ...ctx.draft,
        isbn13: ctx.barcode.isbn13 ?? ctx.draft.isbn13,
        isbn10: ctx.barcode.isbn10 ?? ctx.draft.isbn10,
      };
      const result = await enrichBook(bookToEnrich, settings);
      logDebug('info', 'enrichment', 'Barcode enrichment finished', {
        durationMs: Math.round(performance.now() - startedAt),
        isbn13: bookToEnrich.isbn13,
        isbn10: bookToEnrich.isbn10,
        status: result.status,
        fieldKeys: Object.keys(result.fields),
        rateLimited: result.rateLimited,
      });
      return {
        fields: result.fields,
        enrichmentStatus: result.status,
      };
    },
    [settings],
  );

  const handleOcrRecognized = useCallback(
    (
      target: 'blurb' | 'info_page',
      draftId: string,
      result: OcrRecognitionResult,
    ) => {
      const key = `${draftId}:${target}`;
      lastShotOcrRef.current.set(key, { target, result });

      const lowConf =
        result.confidence < GLARE_RECOVERY_CONFIDENCE_THRESHOLD ||
        result.text.trim().length < GLARE_RECOVERY_MIN_CHARS;

      setGlarePrompt((prev) => {
        if (prev && prev.draftId === draftId && prev.target === target) {
          return { ...prev, shot1Result: result };
        }
        if (lowConf) {
          return {
            draftId,
            target,
            shot1Result: result,
            reason: 'low-confidence',
          };
        }
        return prev;
      });
    },
    [],
  );

  const defaultOcrHandler = useCallback(
    (ctx: OcrRequestContext) => runDefaultOcr(ctx, handleOcrRecognized),
    [handleOcrRecognized],
  );

  const resolvedHooks = useMemo<ScanHooks>(
    () => ({
      onOcrRequested: hooks?.onOcrRequested ?? defaultOcrHandler,
      onBarcodeDecoded: hooks?.onBarcodeDecoded ?? defaultBarcodeHandler,
    }),
    [defaultBarcodeHandler, defaultOcrHandler, hooks?.onBarcodeDecoded, hooks?.onOcrRequested],
  );

  const machine = useMemo(() => {
    return new ScanStateMachine({
      hooks: resolvedHooks,
      imageProcessor: {
        applyFilter: async (img, mode) => {
          if (visionClientRef.current) {
            return visionClientRef.current.applyFilter(img, mode);
          }
          return mode === 'ocr-soft'
            ? prepareOcrImage(img)
            : mode === 'scanny'
              ? applyScannyFilter(img)
              : enhanceColorCover(img);
        },
      },
    });
  }, []);

  const [workflowState, setWorkflowState] = useState<ScanWorkflowState>(() =>
    machine.getState(),
  );
  const { mediaType } = workflowState;
  const isMusic = mediaType === 'music';
  const activeAutoAdvanceSeconds = sessionConfig?.autoAdvanceSeconds ?? 0;
  const duplicateInterrupt = Boolean(
    workflowState.duplicateWarning &&
      !workflowState.duplicateWarning.acknowledged,
  );
  const isScanningActive =
    active && sessionPhase === 'scanning' && !duplicateInterrupt;

  useEffect(() => {
    return machine.subscribe((next) => {
      setWorkflowState(next);
    });
  }, [machine]);

  useEffect(() => {
    machine.setHooks(resolvedHooks);
  }, [resolvedHooks, machine]);

  // Sync authorsInput when draft changes externally (new book, duplicate copy, API/OCR fill)
  const draftAuthorsJoined = workflowState.draft.authors.join('; ');
  const lastDraftIdRef = useRef(workflowState.draft.id);
  useEffect(() => {
    if (lastDraftIdRef.current !== workflowState.draft.id) {
      lastDraftIdRef.current = workflowState.draft.id;
      setAuthorsInput(draftAuthorsJoined);
      return;
    }
    if (!workflowState.draft.userEditedFields.includes('authors')) {
      setAuthorsInput(draftAuthorsJoined);
    }
  }, [
    workflowState.draft.id,
    draftAuthorsJoined,
    workflowState.draft.userEditedFields,
  ]);

  const disposeSessionWorkers = useCallback(() => {
    visionClientRef.current?.dispose();
    visionClientRef.current = null;
    barcodeClientRef.current?.dispose();
    barcodeClientRef.current = null;
    zslBufferRef.current?.clear();
  }, []);

  // Load persisted settings on mount
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const loaded = await getSettings();
        if (cancelled) return;
        setSettings(loaded);
        audioFeedback.setEnabled(loaded.audioChime);
        machine.setThumbnailMaxDim(
          Math.max(loaded.thumbnailWidth, loaded.thumbnailHeight, 200),
        );
        machine.setSessionDefaults({
          location: loaded.stickyLocation,
          tags: loaded.stickyTags,
        });
        machine.setScanFlow(loaded.scanFlow);
      } catch {
        // Fallback to defaults if IndexedDB read fails.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [machine]);

  const clearShotCooldown = useCallback(() => {
    shotCooldownUntilRef.current = null;
    lastArmedStepKeyRef.current = null;
    capturingWithSceneChangeRef.current = false;
  }, []);

  // Dispose workers on unmount or when tab becomes inactive
  useEffect(() => {
    if (!active) {
      sessionSeqRef.current += 1;
      disposeSessionWorkers();
      clearShotCooldown();
      setSessionPhase('setup');
      setSessionConfig(null);
      setStartupStatus(null);
    }
  }, [active, clearShotCooldown, disposeSessionWorkers]);

  useEffect(() => {
    return () => {
      sessionSeqRef.current += 1;
      disposeSessionWorkers();
    };
  }, [disposeSessionWorkers]);

  const handleUpdateSetupSettings = useCallback(
    (patch: Partial<AppSettings>) => {
      setSettings((prev) => ({
        ...prev,
        ...patch,
        enabledProviders: {
          ...prev.enabledProviders,
          ...patch.enabledProviders,
        },
      }));
      if (patch.audioChime !== undefined) {
        audioFeedback.setEnabled(patch.audioChime);
      }
      if (patch.stickyLocation !== undefined || patch.stickyTags !== undefined) {
        machine.setSessionDefaults({
          location: patch.stickyLocation,
          tags: patch.stickyTags,
        });
      }
      void saveSettings(patch)
        .then((saved) => {
          setSettings(saved);
        })
        .catch(() => undefined);
    },
    [machine],
  );

  const wakeScanner = useCallback(() => {
    wakefulGateRef.current?.wake();
    setWakeState('active');
  }, []);

  const clearDeskCalibration = useCallback((reason?: string) => {
    const wasCalibrated =
      wakefulGateRef.current?.isCalibrated() ||
      wakefulGateRef.current?.isCalibrating();
    wakefulGateRef.current?.clearCalibration();
    calibrationImuBaselineRef.current = null;
    gyroBumpCountRef.current = 0;
    setCalibrationState('idle');
    setIsEmptyBackground(false);
    if (wasCalibrated && reason) {
      logDebug('info', 'vision', 'Desk calibration cleared', { reason });
    }
  }, []);

  const handleBeginDeskCalibration = useCallback(() => {
    calibrationImuBaselineRef.current = null;
    gyroBumpCountRef.current = 0;
    wakefulGateRef.current?.beginCalibration();
    setWakeState('active');
    setCalibrationState('calibrating');
    setIsEmptyBackground(false);
    logDebug('info', 'vision', 'Empty desk calibration started');
  }, []);

  const handleResetDeskCalibration = useCallback(() => {
    clearDeskCalibration('user-reset');
    wakeScanner();
  }, [clearDeskCalibration, wakeScanner]);

  const handleSelectedCameraChange = useCallback(
    (deviceId: string) => {
      if (
        activeDeviceIdRef.current !== null &&
        activeDeviceIdRef.current !== deviceId
      ) {
        clearDeskCalibration('camera-switch');
        wakeScanner();
      }
      activeDeviceIdRef.current = deviceId;
    },
    [clearDeskCalibration, wakeScanner],
  );

  const armShotCooldown = useCallback(
    (options?: { requireSceneChange?: boolean; nowMs?: number }) => {
      const now = options?.nowMs ?? Date.now();
      const deadlineMs = computeShotCooldownDeadline(
        now,
        activeMinShotIntervalSeconds,
      );
      const currentState = machine.getState();
      shotCooldownUntilRef.current = deadlineMs;
      lastArmedStepKeyRef.current = `${currentState.draft.id}:${currentState.step}`;

      const nextStepIsBookCamera =
        currentState.step !== 'review' && currentState.step !== 'barcode';
      waitingForNextSubjectRef.current = nextStepIsBookCamera;

      void visionClientRef.current
        ?.resetBestShot({
          cooldownMs: activeMinShotIntervalMs,
          requireSceneChange:
            Boolean(options?.requireSceneChange) && nextStepIsBookCamera,
        })
        .catch(() => undefined);
      barcodeClientRef.current?.resetDebouncer();
    },
    [activeMinShotIntervalMs, activeMinShotIntervalSeconds, machine],
  );

  const handleStartSession = useCallback(async () => {
    if (sessionPhase !== 'setup') return;

    const seq = ++sessionSeqRef.current;
    const config = buildScanSessionConfig(settings, mediaType);
    const startedAt = performance.now();

    setSessionPhase('initializing');
    setStartupStatus('Locking in session settings & warming up workers…');
    setSessionConfig(config);

    // Apply locked-in settings to state machine and audio feedback
    audioFeedback.setEnabled(config.audioChime);
    machine.setScanFlow(config.scanFlow);
    machine.setThumbnailMaxDim(
      Math.max(settings.thumbnailWidth, settings.thumbnailHeight, 200),
    );
    machine.setSessionDefaults({
      location: settings.stickyLocation,
      tags: settings.stickyTags,
    });

    // Clean up any stale workers before creating fresh ones for this session
    disposeSessionWorkers();

    const warmupTasks: Promise<unknown>[] = [];

    if (config.needsVisionWorker) {
      const vision = new VisionClient();
      visionClientRef.current = vision;
      warmupTasks.push(
        vision
          .configureBestShot({
            sharpnessThreshold: config.sharpnessThreshold,
            holdDurationMs: config.holdDurationMs,
            cooldownMs: config.minShotIntervalSeconds * 1000,
            sceneChangeThreshold: SCENE_CHANGE_DHASH_THRESHOLD,
          })
          .catch(() => undefined),
      );
    }

    if (config.needsBarcodeWorker) {
      const barcode = new BarcodeClient({ mediaType });
      barcodeClientRef.current = barcode;
      warmupTasks.push(barcode.init().catch(() => undefined));
    }

    // Warm up OCR models in the background if blurb or copyright stages are enabled
    if (config.needsOcrWorker) {
      void initOcrService().catch(() => undefined);
    }

    await Promise.all(warmupTasks);

    if (seq !== sessionSeqRef.current) return;

    stepEnteredAtRef.current = Date.now();
    waitingForNextSubjectRef.current = false;
    activeDeviceIdRef.current = null;
    clearShotCooldown();
    clearDeskCalibration();
    wakeScanner();
    setMetrics(INITIAL_METRICS);
    setGlarePrompt(null);
    setCarouselOpen(false);
    setOptionsDrawerOpen(false);
    setMobileSheetExpanded(false);
    setStartupStatus(null);
    setSessionPhase('scanning');

    logDebug('info', 'scan', 'Scanning session started', {
      initMs: Math.round(performance.now() - startedAt),
      enabledStages: config.enabledStages,
      autoCaptureEnabled: config.autoCaptureEnabled,
      sharpnessThreshold: config.sharpnessThreshold,
      holdDurationMs: config.holdDurationMs,
      minShotIntervalSeconds: config.minShotIntervalSeconds,
      autoAdvanceSeconds: config.autoAdvanceSeconds,
    });
  }, [
    clearDeskCalibration,
    clearShotCooldown,
    disposeSessionWorkers,
    machine,
    mediaType,
    sessionPhase,
    settings,
    wakeScanner,
  ]);

  const handleStopSession = useCallback(() => {
    sessionSeqRef.current += 1;
    visionTelemetryRef.current?.flush(Date.now());
    disposeSessionWorkers();
    waitingForNextSubjectRef.current = false;
    activeDeviceIdRef.current = null;
    clearShotCooldown();
    clearDeskCalibration();
    wakeScanner();
    setSessionConfig(null);
    setStartupStatus(null);
    setGlarePrompt(null);
    setCarouselOpen(false);
    setOptionsDrawerOpen(false);
    setMobileSheetExpanded(false);
    setCountdownRemaining(null);
    setMetrics(INITIAL_METRICS);
    setSessionPhase('setup');

    logDebug('info', 'scan', 'Scanning session stopped', {
      booksSavedInSession: machine.getState().booksSavedInSession,
    });
  }, [
    clearDeskCalibration,
    clearShotCooldown,
    disposeSessionWorkers,
    machine,
    wakeScanner,
  ]);

  // Subscribe to device orientation & gyro sensors only during active scanning
  useEffect(() => {
    if (!isScanningActive) {
      imuServiceRef.current?.stop();
      setImu(INITIAL_IMU_SNAPSHOT);
      return;
    }

    const service = new ImuService();
    imuServiceRef.current = service;
    const unsubscribe = service.subscribe((next) => {
      imuRef.current = next;
      setImu(next);

      // Wake immediately from DOZE on handheld pick-up / gyro movement
      if (
        next.available &&
        next.hasMotionData &&
        !next.isSteady &&
        wakefulGateRef.current?.getState() === 'doze'
      ) {
        wakefulGateRef.current.wake();
        setWakeState('active');
      }

      // Auto-clear desk calibration if a mounted phone is bumped or tilted
      if (wakefulGateRef.current?.isCalibrated()) {
        const baseline = calibrationImuBaselineRef.current;
        if (!baseline && next.hasOrientationData) {
          calibrationImuBaselineRef.current = {
            tiltDeg: next.tiltDeg,
            offsetX: next.offsetX,
            offsetY: next.offsetY,
          };
        } else if (baseline && next.hasOrientationData) {
          const dGammaDeg = (next.offsetX - baseline.offsetX) * 20;
          const dBetaDeg = (next.offsetY - baseline.offsetY) * 20;
          const tiltShiftDeg = Math.hypot(dBetaDeg, dGammaDeg);
          const scalarTiltDiff = Math.abs(next.tiltDeg - baseline.tiltDeg);
          if (
            tiltShiftDeg > IMU_BUMP_INVALIDATE_DEG ||
            scalarTiltDiff > IMU_BUMP_INVALIDATE_DEG
          ) {
            clearDeskCalibration('imu-tilt-shift');
            wakeScanner();
            return;
          }
        }

        if (next.hasMotionData && next.angularSpeed > IMU_BUMP_GYRO_RAD_S) {
          gyroBumpCountRef.current += 1;
          if (gyroBumpCountRef.current >= IMU_BUMP_SUSTAINED_SAMPLES) {
            clearDeskCalibration('imu-gyro-bump');
            wakeScanner();
          }
        } else {
          gyroBumpCountRef.current = 0;
        }
      }
    });
    service.start();

    return () => {
      unsubscribe();
      service.stop();
      if (imuServiceRef.current === service) {
        imuServiceRef.current = null;
      }
    };
  }, [clearDeskCalibration, isScanningActive, wakeScanner]);

  // Invalidate desk calibration and wake on viewport resize / orientation change
  useEffect(() => {
    if (!isScanningActive) return;

    const handleGeometryChange = () => {
      clearDeskCalibration('orientation-or-resize');
      wakeScanner();
    };

    window.addEventListener('resize', handleGeometryChange);
    window.addEventListener('orientationchange', handleGeometryChange);
    return () => {
      window.removeEventListener('resize', handleGeometryChange);
      window.removeEventListener('orientationchange', handleGeometryChange);
    };
  }, [clearDeskCalibration, isScanningActive, wakeScanner]);

  const triggerFlash = useCallback(() => {
    setFlashActive(true);
    window.setTimeout(() => {
      setFlashActive(false);
    }, 180);
  }, []);

  // Reset best-shot ring buffer & barcode debouncer whenever step or draft changes.
  // Preserves any active inter-shot cooldown across skips, retakes, and next-book advances.
  const prevStepRef = useRef(workflowState.step);
  const prevDraftIdRef = useRef(workflowState.draft.id);
  useEffect(() => {
    const prevStep = prevStepRef.current;
    const prevDraftId = prevDraftIdRef.current;
    prevStepRef.current = workflowState.step;
    prevDraftIdRef.current = workflowState.draft.id;

    if (prevDraftId !== workflowState.draft.id) {
      setGlarePrompt(null);
    }

    const nowMs = Date.now();
    if (prevStep !== workflowState.step) {
      visionTelemetryRef.current?.flush(nowMs);
      logDebug('info', 'scan', 'Step changed', {
        from: prevStep,
        to: workflowState.step,
        elapsedInPrevMs: nowMs - stepEnteredAtRef.current,
        draftId: workflowState.draft.id,
      });
      stepEnteredAtRef.current = nowMs;
    }

    const stepKey = `${workflowState.draft.id}:${workflowState.step}`;
    const alreadyArmedByCapture = lastArmedStepKeyRef.current === stepKey;
    if (alreadyArmedByCapture) {
      lastArmedStepKeyRef.current = null;
    }

    const remainingCooldownMs = getShotCooldownRemainingMs(
      shotCooldownUntilRef.current,
      nowMs,
    );
    const preserveSceneChange =
      capturingWithSceneChangeRef.current &&
      workflowState.step !== 'review' &&
      workflowState.step !== 'barcode';
    const waitingOnBookStep =
      (alreadyArmedByCapture ||
        remainingCooldownMs > 0 ||
        preserveSceneChange) &&
      workflowState.step !== 'review' &&
      workflowState.step !== 'barcode';

    waitingForNextSubjectRef.current = waitingOnBookStep;
    wakeScanner();

    setMetrics({
      ...INITIAL_METRICS,
      waitingForNextSubject: waitingOnBookStep,
      limitingReason: waitingOnBookStep ? 'waiting' : 'moving',
    });
    zslBufferRef.current?.clear();

    if (!alreadyArmedByCapture) {
      void visionClientRef.current
        ?.resetBestShot(
          remainingCooldownMs > 0 || preserveSceneChange
            ? {
                cooldownMs: remainingCooldownMs,
                requireSceneChange: preserveSceneChange,
              }
            : undefined,
        )
        .catch(() => undefined);
      barcodeClientRef.current?.resetDebouncer();
    }

    if (isScanningActive && workflowState.step === 'review') {
      setMobileSheetExpanded(true);
    }

    const nextAutoAdvance = isScanningActive
      ? resolveAutoAdvanceState({
          step: workflowState.step,
          draftId: workflowState.draft.id,
          prevDraftId,
          autoAdvanceSeconds: activeAutoAdvanceSeconds,
          paused: countdownPausedRef.current,
        })
      : { paused: false, countdownRemaining: null };
    countdownPausedRef.current = nextAutoAdvance.paused;
    setCountdownPaused(nextAutoAdvance.paused);
    setCountdownRemaining(nextAutoAdvance.countdownRemaining);
  }, [
    activeAutoAdvanceSeconds,
    isScanningActive,
    wakeScanner,
    workflowState.draft.id,
    workflowState.step,
  ]);

  const getSampleCanvas = useCallback(() => {
    if (!sampleCanvasRef.current) {
      sampleCanvasRef.current = document.createElement('canvas');
    }
    return sampleCanvasRef.current;
  }, []);

  const getProbeCanvas = useCallback(() => {
    if (!probeCanvasRef.current) {
      probeCanvasRef.current = document.createElement('canvas');
    }
    return probeCanvasRef.current;
  }, []);

  const getFullResCanvas = useCallback(() => {
    if (!fullResCanvasRef.current) {
      fullResCanvasRef.current = document.createElement('canvas');
    }
    return fullResCanvasRef.current;
  }, []);

  const handleManualCapture = useCallback(async () => {
    wakeScanner();
    const { step: currentStep, draft: { id: capturedDraftId } } = machine.getState();
    if (currentStep === 'review' || captureBusyRef.current) return;
    const seq = sessionSeqRef.current;
    const isCurrentCapture = () => {
      const { step, draft } = machine.getState();
      return seq === sessionSeqRef.current && step === currentStep && draft.id === capturedDraftId;
    };

    const video = videoRef.current;
    if (!video) return;

    captureBusyRef.current = true;
    setIsCapturing(true);
    const captureStartedAt = performance.now();
    try {
      let frameSource: 'takePhoto' | 'zsl-best' | 'fresh-1920' = 'fresh-1920';
      let frame: ImageData | null = null;
      const crop =
        video.videoWidth > 0 && video.videoHeight > 0
          ? resolveStepCrop(video, guideFrameRef.current, currentStep)
          : null;

      if (currentStep !== 'barcode') {
        const activeStream =
          video.srcObject instanceof MediaStream ? video.srcObject : null;
        if (isImageCaptureSupported(activeStream)) {
          try {
            const still = await captureBestStillFrame(
              video,
              activeStream,
              STILL_CAPTURE_MAX_DIM,
              undefined,
              crop ? { normalizedCrop: crop.normalizedRect } : undefined,
            );
            frame = still.imageData;
            frameSource =
              still.source === 'takePhoto' ? 'takePhoto' : 'fresh-1920';
          } catch {
            // Fall through to ZSL / video frame fallback
          }
        }
        if (!frame) {
          const zslEntry = zslBufferRef.current?.findBest(undefined, 350);
          if (zslEntry) {
            frame = bitmapToImageData(
              zslEntry.bitmap,
              getFullResCanvas(),
              1920,
              zslEntry.cropped ? undefined : crop?.sourceRect,
            );
            if (frame) frameSource = 'zsl-best';
          }
        }
      }
      if (!frame) {
        frame = grabVideoFrame(
          video,
          getFullResCanvas(),
          1920,
          crop?.sourceRect,
        );
      }
      if (!frame || !isCurrentCapture()) return;

      // On barcode step, attempt one direct barcode decode before falling back to image capture
      const barcode = barcodeClientRef.current;
      if (currentStep === 'barcode' && barcode) {
        try {
          const parsed = await barcode.decodeBarcode(frame);
          if (!isCurrentCapture()) return;
          if (parsed) {
            barcode.resetDebouncer();
            const dupes = await machine.handleBarcodeDecoded(parsed, frame);
            if (seq !== sessionSeqRef.current || machine.getState().draft.id !== capturedDraftId) return;
            armShotCooldown({ requireSceneChange: false });
            logDebug('info', 'capture', 'Manual barcode capture decoded', {
              format: parsed.barcodeFormat,
              isbn13: parsed.isbn13,
              dupes: dupes.length,
              durationMs: Math.round(performance.now() - captureStartedAt),
              width: frame.width,
              height: frame.height,
            });
            triggerFlash();
            if (dupes.length > 0) {
              audioFeedback.playWarning();
            } else {
              audioFeedback.playBarcode();
            }
            return;
          }
        } catch {
          // Fall back to plain frame capture
        }
      }

      if (!isCurrentCapture()) return;
      const requireSceneChange = currentStep !== 'barcode';
      capturingWithSceneChangeRef.current = requireSceneChange;
      const captured = await machine.captureStepFrame(frame, currentStep);
      if (!captured || seq !== sessionSeqRef.current || machine.getState().draft.id !== capturedDraftId) return;
      armShotCooldown({ requireSceneChange });
      if (
        (currentStep === 'blurb' || currentStep === 'info_page') &&
        metrics.hasGlare
      ) {
        setGlarePrompt({
          draftId: capturedDraftId,
          target: currentStep,
          shot1Result: lastShotOcrRef.current.get(
            `${capturedDraftId}:${currentStep}`,
          )?.result,
          reason: 'glare',
        });
      }
      zslBufferRef.current?.clear();
      logDebug('info', 'capture', `Manual capture ${currentStep}`, {
        durationMs: Math.round(performance.now() - captureStartedAt),
        elapsedInStepMs: Date.now() - stepEnteredAtRef.current,
        frameSource,
        width: frame.width,
        height: frame.height,
        lastSharpness: Math.round(metrics.sharpness),
        lastMotion: Number(metrics.motion.toFixed(1)),
        autoCaptureEnabled,
      });
      triggerFlash();
      audioFeedback.playShutter();
    } finally {
      capturingWithSceneChangeRef.current = false;
      captureBusyRef.current = false;
      setIsCapturing(false);
    }
  }, [
    armShotCooldown,
    autoCaptureEnabled,
    getFullResCanvas,
    machine,
    metrics.hasGlare,
    metrics.motion,
    metrics.sharpness,
    triggerFlash,
    wakeScanner,
  ]);

  const handleCaptureGlareSecondShot = useCallback(async () => {
    const prompt = glarePrompt;
    const video = videoRef.current;
    if (!prompt || !video || captureBusyRef.current) return;

    captureBusyRef.current = true;
    setGlarePrompt((prev) =>
      prev ? { ...prev, capturingSecondShot: true } : null,
    );
    try {
      const activeStream =
        video.srcObject instanceof MediaStream ? video.srcObject : null;
      const crop =
        video.videoWidth > 0 && video.videoHeight > 0
          ? resolveStepCrop(video, guideFrameRef.current, prompt.target)
          : null;
      let frame: ImageData | null = null;
      if (isImageCaptureSupported(activeStream)) {
        try {
          const still = await captureBestStillFrame(
            video,
            activeStream,
            STILL_CAPTURE_MAX_DIM,
            undefined,
            crop ? { normalizedCrop: crop.normalizedRect } : undefined,
          );
          frame = still.imageData;
        } catch {
          // Fall through to video frame
        }
      }
      if (!frame) {
        frame = grabVideoFrame(
          video,
          getFullResCanvas(),
          1920,
          crop?.sourceRect,
        );
      }
      if (!frame) return;

      armShotCooldown({ requireSceneChange: true });
      triggerFlash();
      audioFeedback.playShutter();

      const prepared = visionClientRef.current
        ? await visionClientRef.current.applyFilter(frame, 'ocr-soft')
        : prepareOcrImage(frame);

      const shot2 = await recognizeText(prepared);
      const shot1 =
        prompt.shot1Result ??
        lastShotOcrRef.current.get(`${prompt.draftId}:${prompt.target}`)?.result;

      const fused = shot1 ? fuseOcrResults(shot1, shot2) : shot2;
      const payload = buildOcrPayloadFromResult(prompt.target, fused);
      const fields: Partial<BookRecord> = { ...(payload.fields ?? {}) };
      if (payload.ocrRawText) {
        fields.ocrRawText = payload.ocrRawText;
        if (
          prompt.target === 'info_page' &&
          !fields.isbn13 &&
          !fields.isbn10
        ) {
          const extracted = extractIsbnsFromText(payload.ocrRawText);
          if (extracted.isbn13) fields.isbn13 = extracted.isbn13;
          if (extracted.isbn10) fields.isbn10 = extracted.isbn10;
        }
      }

      // Apply fused result without overwriting user-edited fields
      machine.applyExternalEnrichment(prompt.draftId, fields, undefined, {
        onlyIfEmpty: false,
      });

      logDebug('info', 'ocr', '2-shot glare text fusion applied', {
        target: prompt.target,
        shot1Conf: shot1 ? Math.round(shot1.confidence) : undefined,
        shot2Conf: Math.round(shot2.confidence),
        fusedConf: Math.round(fused.confidence),
        fusedChars: fused.text.length,
      });
    } catch (err) {
      logDebug('warn', 'ocr', '2-shot glare recovery failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      captureBusyRef.current = false;
      setGlarePrompt(null);
    }
  }, [armShotCooldown, getFullResCanvas, glarePrompt, machine, triggerFlash]);

  const handleSaveAndNext = useCallback(async () => {
    const { step, mediaType, duplicateWarning, draft, images } = machine.getState();
    if (
      isSaving || (mediaType === 'music' && (step !== 'review' || !images.cover)) ||
      (duplicateWarning && !duplicateWarning.acknowledged)
    ) return;
    setIsSaving(true);
    setCountdownRemaining(null);
    const startedAt = performance.now();
    const seq = sessionSeqRef.current;
    try {
      if (mediaType === 'music' && (
        !(await machine.canSaveMusicReview()) ||
        seq !== sessionSeqRef.current ||
        machine.getState().draft.id !== draft.id ||
        machine.getState().step !== 'review'
      )) return;
      const saved = await machine.saveAndAdvance();
      logDebug('info', 'scan', 'Catalog item saved', {
        bookId: saved.id,
        durationMs: Math.round(performance.now() - startedAt),
        hasTitle: Boolean(saved.title),
        hasIsbn: Boolean(saved.isbn13 || saved.isbn10),
        enrichmentStatus: saved.enrichmentStatus,
        booksSavedInSession: machine.getState().booksSavedInSession,
      });
      audioFeedback.playSave();
      setMobileSheetExpanded(false);
    } finally {
      setIsSaving(false);
    }
  }, [isSaving, machine]);

  // Adaptive background frame evaluation loop (~4.5 fps idle/moving, ~7.5 fps locking)
  // with single-in-flight backpressure and lazy ZSL ImageBitmap snapshotting.
  useEffect(() => {
    if (!isScanningActive || workflowState.step === 'review') {
      return;
    }

    let cancelled = false;
    let timerId: number | undefined;
    const canCreateBitmap = typeof createImageBitmap === 'function';

    const tick = async () => {
      if (cancelled) return;

      const tickStartedAt = performance.now();
      let nextIntervalMs = IDLE_TICK_INTERVAL_MS;

      const { step, draft: { id: capturedDraftId } } = machine.getState();
      const isCurrentStep = () => {
        const current = machine.getState();
        return !cancelled && current.step === step && current.draft.id === capturedDraftId;
      };
      const video = videoRef.current;
      const vision = visionClientRef.current;
      const barcode = barcodeClientRef.current;
      const gate = wakefulGateRef.current;

      evaluateFrame: if (
        !captureBusyRef.current &&
        step !== 'review' &&
        video &&
        video.readyState >= 2 &&
        video.videoWidth > 0 &&
        vision
      ) {
        const crop = resolveStepCrop(video, guideFrameRef.current, step);
        const centerPatchRect = computeInnerCenterRect(crop.sourceRect, 0.2);
        const frameTimestampMs = Date.now();
        const canDoze =
          step === 'barcode' || waitingForNextSubjectRef.current;

        if (gate && gate.isCalibrating()) {
          nextIntervalMs = CALIBRATION_TICK_INTERVAL_MS;
          const probeFrame = grabVideoFrame(
            video,
            getProbeCanvas(),
            PROBE_MAX_DIM,
            centerPatchRect,
          );
          if (probeFrame && !cancelled) {
            const probeGray = toGrayscale(
              probeFrame.data,
              probeFrame.width,
              probeFrame.height,
            );
            const calRes = gate.pushCalibrationFrame(
              probeGray,
              probeFrame.width,
              probeFrame.height,
            );
            if (calRes.done && !cancelled) {
              if (imuRef.current.hasOrientationData) {
                calibrationImuBaselineRef.current = {
                  tiltDeg: imuRef.current.tiltDeg,
                  offsetX: imuRef.current.offsetX,
                  offsetY: imuRef.current.offsetY,
                };
              }
              gyroBumpCountRef.current = 0;
              setCalibrationState('calibrated');
              setIsEmptyBackground(true);
              logDebug('info', 'vision', 'Empty desk calibration completed', {
                probeWidth: probeFrame.width,
                probeHeight: probeFrame.height,
              });
            }
          }
        } else if (gate && gate.getState() === 'doze') {
          const probeFrame = grabVideoFrame(
            video,
            getProbeCanvas(),
            PROBE_MAX_DIM,
            centerPatchRect,
          );
          if (probeFrame && !cancelled) {
            const probeGray = toGrayscale(
              probeFrame.data,
              probeFrame.width,
              probeFrame.height,
            );
            const probeRes = gate.evaluate(
              probeGray,
              probeFrame.width,
              probeFrame.height,
              frameTimestampMs,
              { canDoze },
            );
            if (!cancelled) {
              setWakeState((prev) =>
                prev === probeRes.state ? prev : probeRes.state,
              );
              setIsEmptyBackground((prev) =>
                prev === probeRes.isEmptyBackground
                  ? prev
                  : probeRes.isEmptyBackground,
              );
            }
            nextIntervalMs =
              probeRes.state === 'doze' ? DOZE_TICK_INTERVAL_MS : 20;
          } else {
            nextIntervalMs = DOZE_TICK_INTERVAL_MS;
          }
        } else {
          const evalMaxDim =
            step === 'barcode' ? BARCODE_PROXY_MAX_DIM : VISION_PROXY_MAX_DIM;
          const grabStart = performance.now();
          const sampleFrame = grabVideoFrame(
            video,
            getSampleCanvas(),
            evalMaxDim,
            crop.sourceRect,
          );
          const grabMs = performance.now() - grabStart;

          if (sampleFrame && !cancelled) {
            let isDeskEmpty = false;
            let enteredDoze = false;

            if (gate) {
              const probeDims = computeProbeDimensions(
                centerPatchRect,
                PROBE_MAX_DIM,
              );
              const probeGray = extractCenterGrayscaleProbe(
                sampleFrame.data,
                sampleFrame.width,
                sampleFrame.height,
                probeDims.width,
                probeDims.height,
                0.2,
              );
              const probeRes = gate.evaluate(
                probeGray,
                probeDims.width,
                probeDims.height,
                frameTimestampMs,
                { canDoze },
              );
              isDeskEmpty = probeRes.isEmptyBackground;
              enteredDoze = probeRes.state === 'doze';
              if (!cancelled) {
                setWakeState((prev) =>
                  prev === probeRes.state ? prev : probeRes.state,
                );
                setIsEmptyBackground((prev) =>
                  prev === probeRes.isEmptyBackground
                    ? prev
                    : probeRes.isEmptyBackground,
                );
              }
            }

            if (enteredDoze) {
              nextIntervalMs = DOZE_TICK_INTERVAL_MS;
            } else {
              const evalStart = performance.now();

              try {
                if (step === 'barcode') {
                  nextIntervalMs = BARCODE_TICK_INTERVAL_MS;
                  const [evalRes, confirmed] = await Promise.all([
                    vision.evaluateFrame(sampleFrame, {
                      timestampMs: frameTimestampMs,
                      roi: undefined,
                      useController: false,
                    }),
                    barcode && autoCaptureEnabled && !isDeskEmpty
                      ? barcode.scanFrame(sampleFrame)
                      : Promise.resolve(null),
                  ]);
                  const evalMs = performance.now() - evalStart;

                  if (isCurrentStep()) {
                    setMetrics({
                      sharpness: evalRes.sharpness,
                      motion: evalRes.motion,
                      isSteady: evalRes.isSteady,
                      holdProgress: 0,
                      captureConfidence: 0,
                      hasGlare: evalRes.hasGlare,
                      isLowLight: evalRes.isLowLight,
                      limitingReason: evalRes.limitingReason,
                      waitingForNextSubject: false,
                    });

                    if (isDebugLoggingEnabled()) {
                      visionTelemetryRef.current?.record({
                        step: 'barcode',
                        sharpness: evalRes.sharpness,
                        motion: evalRes.motion,
                        isSteady: evalRes.isSteady,
                        waitingForNextSubject: false,
                        holdProgress: 0,
                        grabMs,
                        evalMs,
                        frameWidth: sampleFrame.width,
                        frameHeight: sampleFrame.height,
                      });
                    }

                    if (confirmed && !captureBusyRef.current) {
                      captureBusyRef.current = true;
                      setIsCapturing(true);
                      try {
                        const captureStart = performance.now();
                        const dupes = await machine.handleBarcodeDecoded(
                          confirmed,
                          sampleFrame,
                        );
                        logDebug('info', 'barcode', 'Barcode confirmed', {
                          format: confirmed.barcodeFormat,
                          text: confirmed.barcodeText,
                          isbn13: confirmed.isbn13,
                          dupes: dupes.length,
                          elapsedInStepMs: Date.now() - stepEnteredAtRef.current,
                          processMs: Math.round(performance.now() - captureStart),
                        });
                        triggerFlash();
                        if (dupes.length > 0) {
                          audioFeedback.playWarning();
                        } else {
                          audioFeedback.playBarcode();
                        }
                      } finally {
                        captureBusyRef.current = false;
                        setIsCapturing(false);
                      }
                    }
                  }
                } else {
                  const evalRes = await vision.evaluateFrame(sampleFrame, {
                    timestampMs: frameTimestampMs,
                    roi: undefined,
                    useController: autoCaptureEnabled,
                    transferBuffer: true,
                  });
                  const evalMs = performance.now() - evalStart;

                  if (isCurrentStep()) {
                    waitingForNextSubjectRef.current =
                      evalRes.waitingForNextSubject;

                    // Lazy ZSL snapshot: only copy ROI ImageBitmap when steadiness is reasonable
                    // and stage is not a calibrated empty desk.
                    if (
                      canCreateBitmap &&
                      !isDeskEmpty &&
                      !evalRes.waitingForNextSubject &&
                      evalRes.steadyScore >= 0.45 &&
                      !evalRes.triggered
                    ) {
                      try {
                        const { bitmap, cropped } = await snapshotVideoBitmap(
                          video,
                          crop.sourceRect,
                        );
                        if (!cancelled && machine.getState().step === step) {
                          zslBufferRef.current?.push(
                            frameTimestampMs,
                            bitmap,
                            evalRes.frameScore,
                            cropped,
                          );
                        } else {
                          bitmap.close();
                        }
                      } catch {
                        // Ignore transient video frame decode errors
                      }
                    }

                    nextIntervalMs =
                      !isDeskEmpty &&
                      !evalRes.waitingForNextSubject &&
                      (evalRes.steadyScore >= 0.45 ||
                        evalRes.captureConfidence >= 0.35)
                        ? LOCKING_TICK_INTERVAL_MS
                        : IDLE_TICK_INTERVAL_MS;

                    setMetrics({
                      sharpness: evalRes.sharpness,
                      motion: evalRes.motion,
                      isSteady: evalRes.isSteady,
                      holdProgress: isDeskEmpty ? 0 : evalRes.holdProgress,
                      captureConfidence: isDeskEmpty
                        ? 0
                        : evalRes.captureConfidence,
                      hasGlare: evalRes.hasGlare,
                      isLowLight: evalRes.isLowLight,
                      limitingReason: evalRes.limitingReason,
                      waitingForNextSubject: evalRes.waitingForNextSubject,
                    });

                    if (isDebugLoggingEnabled()) {
                      visionTelemetryRef.current?.record({
                        step,
                        sharpness: evalRes.sharpness,
                        motion: evalRes.motion,
                        isSteady: evalRes.isSteady,
                        waitingForNextSubject: evalRes.waitingForNextSubject,
                        holdProgress: isDeskEmpty ? 0 : evalRes.holdProgress,
                        grabMs,
                        evalMs,
                        frameWidth: sampleFrame.width,
                        frameHeight: sampleFrame.height,
                      });
                    }

                    const imuGateAllowsCapture =
                      !imuRef.current.available ||
                      !imuRef.current.hasMotionData ||
                      imuRef.current.isSteady;

                    if (
                      autoCaptureEnabled &&
                      !isDeskEmpty &&
                      evalRes.triggered &&
                      imuGateAllowsCapture &&
                      !captureBusyRef.current
                    ) {
                      captureBusyRef.current = true;
                      setIsCapturing(true);
                      try {
                        const captureStart = performance.now();
                        const activeStream =
                          video.srcObject instanceof MediaStream
                            ? video.srcObject
                            : null;
                        let stillImageData: ImageData | null = null;
                        if (isImageCaptureSupported(activeStream)) {
                          try {
                            const still = await captureBestStillFrame(
                              video,
                              activeStream,
                              STILL_CAPTURE_MAX_DIM,
                              undefined,
                              { normalizedCrop: crop.normalizedRect },
                            );
                            if (still.source === 'takePhoto') {
                              stillImageData = still.imageData;
                            }
                          } catch {
                            // Fall through to ZSL / video frame fallback
                          }
                        }

                        if (!isCurrentStep()) break evaluateFrame;

                        // Fall back to the exact winning ZSL bitmap if takePhoto is unavailable
                        const zslEntry = stillImageData
                          ? null
                          : zslBufferRef.current?.findBest(
                              evalRes.bestTimestampMs,
                            );
                        const zslImageData = zslEntry
                          ? bitmapToImageData(
                              zslEntry.bitmap,
                              getFullResCanvas(),
                              1920,
                              zslEntry.cropped ? undefined : crop.sourceRect,
                            )
                          : null;
                        const freshFrame =
                          stillImageData || zslImageData
                            ? null
                            : grabVideoFrame(
                                video,
                                getFullResCanvas(),
                                1920,
                                crop.sourceRect,
                              );
                        const frameSource = stillImageData
                          ? 'takePhoto'
                          : zslImageData
                            ? 'zsl-best'
                            : freshFrame
                              ? 'fresh-1920'
                              : evalRes.bestImageData
                                ? 'buffered-proxy'
                                : 'sample-fallback';
                        const hiRes =
                          stillImageData ??
                          zslImageData ??
                          freshFrame ??
                          evalRes.bestImageData ??
                          sampleFrame;
                        zslBufferRef.current?.clear();
                        await machine.captureStepFrame(hiRes, step);
                        if (
                          (step === 'blurb' || step === 'info_page') &&
                          evalRes.hasGlare
                        ) {
                          setGlarePrompt({
                            draftId: capturedDraftId,
                            target: step,
                            shot1Result: lastShotOcrRef.current.get(
                              `${capturedDraftId}:${step}`,
                            )?.result,
                            reason: 'glare',
                          });
                        }
                        logDebug('info', 'capture', `Auto-captured ${step}`, {
                          sharpness: Math.round(evalRes.sharpness),
                          motion: Number(evalRes.motion.toFixed(2)),
                          confidence: Number(
                            evalRes.captureConfidence.toFixed(2),
                          ),
                          steadyElapsedMs: Math.round(evalRes.steadyElapsedMs),
                          elapsedInStepMs: Date.now() - stepEnteredAtRef.current,
                          processMs: Math.round(
                            performance.now() - captureStart,
                          ),
                          frameSource,
                          width: hiRes.width,
                          height: hiRes.height,
                        });
                        triggerFlash();
                        audioFeedback.playShutter();
                      } finally {
                        captureBusyRef.current = false;
                        setIsCapturing(false);
                      }
                    }
                  }
                }
              } catch (err) {
                logDebug('warn', 'vision', 'Frame evaluation failed', {
                  step,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
          }
        }
      }

      if (!cancelled) {
        const elapsedMs = performance.now() - tickStartedAt;
        const delayMs = Math.max(20, Math.round(nextIntervalMs - elapsedMs));
        timerId = window.setTimeout(() => void tick(), delayMs);
      }
    };

    timerId = window.setTimeout(() => void tick(), IDLE_TICK_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    isScanningActive,
    autoCaptureEnabled,
    getFullResCanvas,
    getProbeCanvas,
    getSampleCanvas,
    machine,
    triggerFlash,
    workflowState.draft.id,
    workflowState.step,
  ]);

  // Auto-advance countdown timer in Review step
  useEffect(() => {
    if (
      !isScanningActive ||
      activeAutoAdvanceSeconds <= 0 ||
      workflowState.step !== 'review' ||
      countdownPaused ||
      countdownRemaining === null ||
      (workflowState.duplicateWarning &&
        !workflowState.duplicateWarning.acknowledged)
    ) {
      return;
    }

    if (countdownRemaining <= 0) {
      void handleSaveAndNext();
      return;
    }

    const id = window.setTimeout(() => {
      setCountdownRemaining((prev) =>
        prev !== null ? Math.max(0, prev - 1) : null,
      );
    }, 1000);

    return () => {
      window.clearTimeout(id);
    };
  }, [
    activeAutoAdvanceSeconds,
    countdownPaused,
    countdownRemaining,
    handleSaveAndNext,
    isScanningActive,
    workflowState.duplicateWarning,
    workflowState.step,
  ]);

  const pauseAutoAdvance = useCallback(() => {
    setCountdownPaused(true);
  }, []);

  // Global keyboard shortcuts (ignored when an input/textarea/select is focused)
  useEffect(() => {
    if (!isScanningActive) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return;
      }

      if (
        isEditableElementFocused(event.target) ||
        isEditableElementFocused(document.activeElement)
      ) {
        return;
      }

      const key = event.key;
      const currentStep = machine.getState().step;

      if (key === ' ' || event.code === 'Space') {
        if (currentStep !== 'review') {
          event.preventDefault();
          void handleManualCapture();
        }
        return;
      }

      if (key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        void handleSaveAndNext();
        return;
      }

      if (key === 's' || key === 'S') {
        const currentState = machine.getState();
        const isRequiredCover =
          currentState.mediaType === 'music' && currentStep === 'cover';
        if (currentStep !== 'review' && !isRequiredCover) {
          event.preventDefault();
          machine.skipStep();
        }
        return;
      }

      if (key === 'r' || key === 'R') {
        event.preventDefault();
        machine.retakeStep();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isScanningActive, handleManualCapture, handleSaveAndNext, machine]);

  const handleSessionLocationChange = (value: string) => {
    machine.setSessionDefaults({ location: value });
    void saveSettings({ stickyLocation: value.trim() || undefined })
      .then(setSettings)
      .catch(() => undefined);
  };

  const handleAddStickyTag = () => {
    const clean = tagDraft.trim();
    if (!clean) return;
    const currentTags = workflowState.sessionDefaults.tags;
    if (currentTags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setTagDraft('');
      return;
    }
    const nextTags = [...currentTags, clean];
    setTagDraft('');
    machine.setSessionDefaults({ tags: nextTags });
    void saveSettings({ stickyTags: nextTags })
      .then(setSettings)
      .catch(() => undefined);
  };

  const handleRemoveStickyTag = (tagToRemove: string) => {
    const nextTags = workflowState.sessionDefaults.tags.filter(
      (t) => t !== tagToRemove,
    );
    machine.setSessionDefaults({ tags: nextTags });
    void saveSettings({ stickyTags: nextTags })
      .then(setSettings)
      .catch(() => undefined);
  };

  const handleTagKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      handleAddStickyTag();
    }
  };

  const handleScanFlowChange = useCallback(
    (nextFlow: ScanStageConfig[]) => {
      machine.setScanFlow(nextFlow);
      setSettings((prev) => ({ ...prev, scanFlow: nextFlow }));
      void saveSettings({ scanFlow: nextFlow }).catch(() => undefined);
    },
    [machine],
  );

  const updateField = <K extends keyof Omit<BookRecord, 'id' | 'createdAt'>>(
    field: K,
    value: BookRecord[K],
  ) => {
    pauseAutoAdvance();
    machine.updateDraft({ [field]: value } as Partial<
      Omit<BookRecord, 'id' | 'createdAt'>
    >);
  };

  const barcodeThumbUrl = useBlobUrl(workflowState.images.barcode?.thumb);
  const coverThumbUrl = useBlobUrl(workflowState.images.cover?.thumb);
  const blurbThumbUrl = useBlobUrl(workflowState.images.blurb?.thumb);
  const infoPageThumbUrl = useBlobUrl(workflowState.images.infoPage?.thumb);

  const includesInfoPage =
    workflowState.step === 'info_page' ||
    Boolean(workflowState.images.infoPage) ||
    machine.needsInfoPage();

  const progressInfo = getStepProgressInfo(
    workflowState.step,
    includesInfoPage,
    workflowState.scanFlow,
    mediaType,
  );
  const guideMode: FramingGuideMode =
    workflowState.step === 'barcode' ? 'barcode' : 'book';

  const confidencePct =
    wakeState === 'doze' || isEmptyBackground
      ? 0
      : Math.min(
          100,
          Math.round(
            workflowState.step === 'barcode'
              ? (metrics.sharpness /
                  Math.max(1, activeSharpnessThreshold * 1.5)) *
                  100
              : metrics.holdProgress * 100,
          ),
        );
  const isSharp =
    wakeState === 'doze' || isEmptyBackground
      ? false
      : workflowState.step === 'barcode'
        ? metrics.sharpness >= activeSharpnessThreshold
        : metrics.captureConfidence >= 0.72;

  const hudStatusLabel = (() => {
    if (calibrationState === 'calibrating') {
      return 'Calibrating desk…';
    }
    if (wakeState === 'doze') {
      return 'Standby — place item or tap';
    }
    if (calibrationState === 'calibrated' && isEmptyBackground) {
      return 'Empty desk — place item';
    }
    if (workflowState.step === 'barcode') {
      if (metrics.hasGlare) return 'Tilt slightly — glare';
      return autoCaptureEnabled ? 'Scanning…' : 'Manual';
    }
    if (metrics.waitingForNextSubject) {
      return isMusic ? 'Reposition to show the artwork…' : 'Turn to next page…';
    }
    if (!autoCaptureEnabled) {
      return metrics.hasGlare
        ? 'Tilt slightly — glare'
        : metrics.isSteady
          ? 'Ready (manual)'
          : 'Hold steady';
    }
    switch (metrics.limitingReason) {
      case 'glare':
        return 'Tilt slightly — glare';
      case 'moving':
        return 'Hold steady';
      case 'focusing':
        return 'Focusing…';
      case 'ready':
        return 'Sharp — snapping…';
      case 'locking':
        return metrics.holdProgress >= 0.45
          ? `Locking ${Math.round(metrics.holdProgress * 100)}%`
          : 'Locking…';
      default:
        return 'Hold steady';
    }
  })();

  const stepThumbUrlMap: Record<ScanStageId, string | undefined> = {
    barcode: barcodeThumbUrl,
    cover: coverThumbUrl,
    blurb: blurbThumbUrl,
    info_page: infoPageThumbUrl,
  };

  const stepShortLabelMap: Record<ScanStageId, string> = {
    barcode: 'Barcode',
    cover: isMusic ? 'Artwork' : 'Cover',
    blurb: 'Back',
    info_page: 'Copyright',
  };

  let enabledThumbIndex = 0;
  const stepThumbItems = workflowState.scanFlow.map((stage) => {
    const numPrefix = stage.enabled ? `${++enabledThumbIndex}. ` : '';
    return {
      step: stage.id,
      label: `${numPrefix}${stepShortLabelMap[stage.id]}`,
      url: stepThumbUrlMap[stage.id],
      optional:
        !stage.enabled || (stage.id === 'info_page' && !includesInfoPage),
    };
  });

  const dupWarning = workflowState.duplicateWarning;
  const primaryDuplicate = dupWarning?.matches[0];

  if (sessionPhase !== 'scanning') {
    return (
      <ScanSessionSetup
        settings={settings}
        booksSavedInSession={workflowState.booksSavedInSession}
        mediaType={mediaType}
        onMediaTypeChange={(kind) => machine.setSessionKind(kind, settings.scanFlow)}
        isStarting={sessionPhase === 'initializing'}
        startupStatus={startupStatus}
        onUpdateSettings={handleUpdateSetupSettings}
        onUpdateScanFlow={handleScanFlowChange}
        onStartSession={() => void handleStartSession()}
      />
    );
  }

  return (
    <div className="scan-workspace">
      {/* Left / Primary Camera Pane */}
      <section className="scan-camera-pane" aria-label="Media scanner camera">
        {/* Glare / low-confidence 2nd-shot recovery banner */}
        {glarePrompt && glarePrompt.draftId === workflowState.draft.id && (
          <div className="duplicate-banner" role="status" aria-live="polite">
            <div className="duplicate-banner-text">
              <Sparkles size={18} aria-hidden="true" className="duplicate-icon" />
              <div>
                <strong>
                  {glarePrompt.reason === 'glare'
                    ? 'Glare detected'
                    : 'Low OCR confidence'}
                </strong>
                <span>
                  {' — shift phone ~5 cm for a 2nd shot to merge text'}
                </span>
              </div>
            </div>
            <div className="duplicate-banner-actions">
              <button
                type="button"
                className="btn-sm btn-primary"
                disabled={Boolean(glarePrompt.capturingSecondShot)}
                onClick={() => void handleCaptureGlareSecondShot()}
              >
                <Camera size={14} aria-hidden="true" />
                <span>
                  {glarePrompt.capturingSecondShot
                    ? 'Fusing…'
                    : 'Capture 2nd Shot'}
                </span>
              </button>
              <button
                type="button"
                className="btn-sm btn-ghost"
                disabled={Boolean(glarePrompt.capturingSecondShot)}
                onClick={() => setGlarePrompt(null)}
              >
                <X size={14} aria-hidden="true" />
                <span>Skip</span>
              </button>
            </div>
          </div>
        )}

        {/* Duplicate ISBN / Barcode interrupt */}
        {dupWarning && !dupWarning.acknowledged && primaryDuplicate && (
          <div className="duplicate-interrupt-backdrop">
            <div
              className="duplicate-banner duplicate-banner--interrupt"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="duplicate-banner-title"
            >
              <div className="duplicate-banner-text">
                <AlertCircle size={18} aria-hidden="true" className="duplicate-icon" />
                <div>
                  <strong id="duplicate-banner-title">Already in catalog</strong>
                  <span>
                    {' — '}
                    {primaryDuplicate.title ||
                      primaryDuplicate.isbn13 ||
                      primaryDuplicate.barcodeText}
                    {primaryDuplicate.location
                      ? ` (${primaryDuplicate.location})`
                      : ''}
                  </span>
                </div>
              </div>
              <div className="duplicate-banner-actions">
                <button
                  type="button"
                  className="btn-sm btn-primary"
                  onClick={() => machine.acknowledgeDuplicateAddCopy()}
                >
                  <CopyPlus size={14} aria-hidden="true" />
                  <span>Add Copy</span>
                </button>
                {onViewExistingBook && (
                  <button
                    type="button"
                    className="btn-sm btn-secondary"
                    onClick={() => onViewExistingBook(primaryDuplicate)}
                  >
                    <ExternalLink size={14} aria-hidden="true" />
                    <span>View Existing</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn-sm btn-ghost"
                  onClick={() => machine.cancelCurrentBook()}
                >
                  <X size={14} aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              </div>
            </div>
          </div>
        )}

        <div
          className="scan-camera-stage"
          onClick={() => {
            if (wakefulGateRef.current?.getState() === 'doze') {
              wakeScanner();
            }
          }}
        >
          <CameraFeed
            active={isScanningActive}
            guideMode={guideMode}
            videoRef={videoRef}
            guideFrameRef={guideFrameRef}
            hideToolbar
            onSelectedDeviceChange={handleSelectedCameraChange}
            onTorchStateChange={setTorchState}
            externalDeviceId={sessionConfig?.cameraDeviceId}
            externalTorchToggleSeq={torchToggleSeq}
            statusOverlay={
              <div className="scan-hud">
                <div className="scan-hud-top">
                  <div className="scan-hud-top-left">
                    <span className="scan-step-pill">{progressInfo.banner}</span>
                    {(workflowState.enrichmentRunning ||
                      workflowState.ocrRunning) && (
                      <span className="scan-bg-pill">
                        <Loader2
                          size={13}
                          aria-hidden="true"
                          className="spin-icon"
                        />
                        {workflowState.ocrRunning
                          ? 'OCR…'
                          : 'ISBN…'}
                      </span>
                    )}
                  </div>

                  <div className="scan-hud-top-right">
                    {torchState.supported && (
                      <button
                        type="button"
                        className={`hud-icon-btn ${torchState.enabled ? 'is-active' : ''} ${
                          !torchState.enabled && metrics.isLowLight ? 'is-suggested' : ''
                        }`}
                        onClick={() => setTorchToggleSeq((n) => n + 1)}
                        aria-pressed={torchState.enabled}
                        aria-label={
                          torchState.enabled
                            ? 'Turn off flashlight'
                            : metrics.isLowLight
                              ? 'Low light — turn on flashlight'
                              : 'Turn on flashlight'
                        }
                        title={
                          torchState.enabled
                            ? 'Flash On'
                            : metrics.isLowLight
                              ? 'Low light — tap flash'
                              : 'Flash'
                        }
                      >
                        <Flashlight size={18} aria-hidden="true" />
                      </button>
                    )}

                    <button
                      type="button"
                      className={`hud-icon-btn ${
                        optionsDrawerOpen || calibrationState === 'calibrated'
                          ? 'is-active'
                          : ''
                      }`}
                      onClick={() => {
                        setOptionsDrawerOpen((v) => !v);
                        setCarouselOpen(false);
                      }}
                      aria-expanded={optionsDrawerOpen}
                      aria-label="Scanner options"
                      title={
                        calibrationState === 'calibrated'
                          ? 'Scanner options (Desk calibrated)'
                          : 'Scanner options'
                      }
                    >
                      <SlidersHorizontal size={18} aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      className={`hud-icon-btn ${carouselOpen ? 'is-active' : ''}`}
                      onClick={() => {
                        setCarouselOpen((v) => !v);
                        setOptionsDrawerOpen(false);
                      }}
                      aria-expanded={carouselOpen}
                      aria-label="Captured photos"
                      title="Captured photos (tap to retake)"
                    >
                      <Images size={18} aria-hidden="true" />
                      {stepThumbItems.some((item) => Boolean(item.url)) && (
                        <span className="hud-icon-badge" aria-hidden="true">
                          {stepThumbItems.filter((item) => Boolean(item.url)).length}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      className={`hud-icon-btn hud-mobile-only ${mobileSheetExpanded ? 'is-active' : ''}`}
                      onClick={() => setMobileSheetExpanded((v) => !v)}
                      aria-expanded={mobileSheetExpanded}
                      aria-label="Current media details"
                      title="Current media details"
                    >
                      <BookOpen size={18} aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      className="hud-stop-btn"
                      onClick={handleStopSession}
                      aria-label="Stop session and return to setup"
                      title="Stop session and return to setup"
                    >
                      <Square size={13} aria-hidden="true" />
                      <span>Stop</span>
                    </button>
                  </div>
                </div>

                {workflowState.step !== 'barcode' &&
                  workflowState.step !== 'review' && (
                    <div className="scan-hud-center-guide">
                      <TiltBullseye
                        imu={imu}
                        onRequestPermission={() => {
                          void imuServiceRef.current?.requestPermissionAndStart();
                        }}
                      />
                    </div>
                  )}

                <div className="scan-hud-bottom-stack">
                  {/* Scanner Options drawer (Harness Empty-Desk Calibration) */}
                  {optionsDrawerOpen && (
                    <div
                      className="hud-options-drawer"
                      role="region"
                      aria-label="Scanner options"
                    >
                      <div className="hud-options-row">
                        <div className="hud-options-copy">
                          <span className="hud-options-title">
                            Mounted Desk Calibration
                          </span>
                          <span className="hud-options-hint">
                            {calibrationState === 'calibrated'
                              ? 'Empty desk learned — suppresses desk auto-captures.'
                              : 'Clear the framing guide, then tap to learn empty desk (~0.5s).'}
                          </span>
                        </div>
                        {calibrationState === 'calibrated' ? (
                          <button
                            type="button"
                            className="hud-calibrate-btn is-calibrated"
                            onClick={handleResetDeskCalibration}
                          >
                            <RotateCcw size={14} aria-hidden="true" />
                            <span>Reset Desk Calibration</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="hud-calibrate-btn"
                            disabled={calibrationState === 'calibrating'}
                            onClick={handleBeginDeskCalibration}
                          >
                            {calibrationState === 'calibrating' ? (
                              <>
                                <Loader2
                                  size={14}
                                  aria-hidden="true"
                                  className="spin-icon"
                                />
                                <span>Calibrating…</span>
                              </>
                            ) : (
                              <>
                                <Crosshair size={14} aria-hidden="true" />
                                <span>Calibrate Empty Desk</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Transparent captured-images carousel overlay (tap any step to retake) */}
                  {carouselOpen && (
                    <div
                      className="hud-carousel-tray"
                      role="list"
                      aria-label="Captured step photos"
                    >
                      {stepThumbItems.map((item) => {
                        const isCurrent = workflowState.step === item.step;
                        return (
                          <button
                            key={item.step}
                            type="button"
                            role="listitem"
                            className={`hud-carousel-card ${isCurrent ? 'is-current' : ''} ${
                              item.url ? 'is-captured' : ''
                            } ${item.optional && !item.url ? 'is-muted' : ''}`}
                            onClick={() => machine.retakeStep(item.step)}
                            title={`Tap to capture or retake ${item.label}`}
                          >
                            <div className="hud-carousel-thumb">
                              {item.url ? (
                                <img src={item.url} alt={`${item.label} preview`} />
                              ) : (
                                <span className="hud-carousel-placeholder">
                                  {isCurrent ? 'Now' : '—'}
                                </span>
                              )}
                            </div>
                            <span className="hud-carousel-label">{item.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {workflowState.step !== 'review' && (
                    <div className="scan-hud-metrics">
                      <div
                        className="sharpness-meter"
                        title="Live focus (sharpness) and capture confidence"
                      >
                        <span className="meter-label">
                          Focus {Math.round(metrics.sharpness)} · Conf{' '}
                          {Math.round(metrics.captureConfidence * 100)}%
                        </span>
                        <div className="meter-track">
                          <div
                            className={`meter-fill ${isSharp ? 'is-sharp' : ''}`}
                            style={{ width: `${confidencePct}%` }}
                          />
                        </div>
                      </div>

                      <span
                        className={`stability-badge ${
                          wakeState === 'doze' ||
                          (calibrationState === 'calibrated' && isEmptyBackground)
                            ? 'is-standby'
                            : metrics.waitingForNextSubject || metrics.hasGlare
                              ? 'is-waiting'
                              : metrics.isSteady
                                ? 'is-steady'
                                : 'is-moving'
                        }`}
                      >
                        {hudStatusLabel}
                      </span>
                    </div>
                  )}

                  {/* Semi-transparent HUD camera action controls */}
                  <div className="scan-hud-actions">
                    {workflowState.step !== 'review' ? (
                      <>
                        <button
                          type="button"
                          className="hud-pill-btn"
                          onClick={() => machine.retakeStep()}
                          disabled={workflowState.stepHistory.length === 0}
                          title="Retake (R)"
                        >
                          <RotateCcw size={16} aria-hidden="true" />
                          <span>Retake</span>
                          <kbd className="shortcut-kbd">R</kbd>
                        </button>

                        <button
                          type="button"
                          className="hud-shutter-btn"
                          onClick={() => void handleManualCapture()}
                          disabled={isCapturing}
                          aria-label="Capture"
                          title="Capture (Space)"
                        >
                          <span className="hud-shutter-inner">
                            <Camera size={22} aria-hidden="true" />
                          </span>
                        </button>

                        <button
                          type="button"
                          className="hud-pill-btn"
                          onClick={() => machine.skipStep()}
                          disabled={!progressInfo.isOptional}
                          title={progressInfo.isOptional ? 'Skip (S)' : 'Front artwork is required'}
                        >
                          <SkipForward size={16} aria-hidden="true" />
                          <span>Skip</span>
                          <kbd className="shortcut-kbd">S</kbd>
                        </button>
                      </>
                    ) : (
                      <div className="review-banner-note">
                        <Check size={18} aria-hidden="true" />
                        <span>
                          Review the details, then press{' '}
                          <strong>Save &amp; Next</strong>.
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            }
          />

          {flashActive && (
            <div className="camera-capture-flash" aria-hidden="true" />
          )}
        </div>
      </section>

      {/* Right / Collapsible Mobile Bottom Sheet Inspector */}
      <aside
        className={`scan-inspector-sheet ${
          mobileSheetExpanded ? 'is-expanded' : ''
        }`}
        aria-label="Current media details and session bar"
      >
        {/* Mobile sheet drag/collapse handle */}
        <button
          type="button"
          className="sheet-mobile-handle"
          onClick={() => setMobileSheetExpanded((v) => !v)}
          aria-expanded={mobileSheetExpanded}
        >
          <span className="sheet-handle-pill" aria-hidden="true" />
          <div className="sheet-handle-summary">
            <span className="sheet-summary-title">
              {workflowState.draft.title.trim() ||
                (isMusic ? workflowState.draft.barcodeText : workflowState.draft.isbn13) ||
                'Current Media Draft'}
            </span>
            <span className="sheet-summary-meta">
              {workflowState.step === 'review'
                ? 'Ready to Save'
                : progressInfo.shortLabel}
              {mobileSheetExpanded ? (
                <ChevronDown size={16} aria-hidden="true" />
              ) : (
                <ChevronUp size={16} aria-hidden="true" />
              )}
            </span>
          </div>
        </button>

        <div className="scan-inspector-body">
          {/* Sticky Session Bar */}
          <div className="session-sticky-bar">
            <div className="session-bar-header">
              <span className="panel-kicker">Sticky Session Defaults</span>
              {workflowState.booksSavedInSession > 0 && (
                <span className="session-saved-pill">
                  {workflowState.booksSavedInSession} saved
                </span>
              )}
            </div>

            <div className="session-location-row">
              <MapPin size={15} aria-hidden="true" className="field-icon" />
              <label htmlFor="sticky-location-input" className="sr-only">
                Sticky Shelf / Location
              </label>
              <input
                id="sticky-location-input"
                type="text"
                className="form-input form-input--compact"
                placeholder="Sticky Location (e.g. Living Room Shelf 2)"
                value={workflowState.sessionDefaults.location ?? ''}
                onChange={(e) => handleSessionLocationChange(e.target.value)}
              />
            </div>

            <div className="session-tags-row">
              <Tag size={15} aria-hidden="true" className="field-icon" />
              <div className="tags-chip-list">
                {workflowState.sessionDefaults.tags.map((tag) => (
                  <span key={tag} className="tag-chip">
                    {tag}
                    <button
                      type="button"
                      className="tag-chip-remove"
                      onClick={() => handleRemoveStickyTag(tag)}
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
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={handleTagKeyDown}
                  onBlur={handleAddStickyTag}
                  aria-label="Add sticky session tag"
                />
              </div>
            </div>
          </div>

          {/* Step Thumbnails Strip */}
          <div className="captured-steps-strip" role="list" aria-label="Captured steps">
            {stepThumbItems.map((item) => {
              const isCurrent = workflowState.step === item.step;
              return (
                <button
                  key={item.step}
                  type="button"
                  role="listitem"
                  className={`step-thumb-card ${isCurrent ? 'is-current' : ''} ${
                    item.url ? 'is-captured' : ''
                  } ${item.optional && !item.url ? 'is-muted' : ''}`}
                  onClick={() => machine.retakeStep(item.step)}
                  title={`Click to capture or retake ${item.label}`}
                >
                  <div className="step-thumb-preview">
                    {item.url ? (
                      <img src={item.url} alt={`${item.label} preview`} />
                    ) : (
                      <span className="step-thumb-placeholder">
                        {isCurrent ? 'Active' : 'Empty'}
                      </span>
                    )}
                  </div>
                  <span className="step-thumb-label">{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* Live-editable draft form */}
          {(workflowState.ocrRunning || workflowState.enrichmentRunning) && (
            <div
              className="draft-status-banner"
              role="status"
              aria-live="polite"
            >
              <Loader2 size={14} aria-hidden="true" className="spin-icon" />
              <span>
                {workflowState.ocrRunning
                  ? 'OCR running…'
                  : 'Looking up metadata…'}
              </span>
            </div>
          )}

          <form
            className="draft-fields-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSaveAndNext();
            }}
            onFocusCapture={pauseAutoAdvance}
          >
            <div className="form-grid">
              <div className="form-field form-field--full">
                <label htmlFor="draft-title">Title</label>
                <input
                  id="draft-title"
                  type="text"
                  className="form-input"
                  placeholder={isMusic ? 'Release title' : 'Book title'}
                  value={workflowState.draft.title}
                  onChange={(e) => updateField('title', e.target.value)}
                />
              </div>

              {isMusic ? (
                <div className="form-field form-field--full">
                  <label htmlFor="draft-artist-credit">Artist credit</label>
                  <input
                    id="draft-artist-credit"
                    type="text"
                    className="form-input"
                    value={workflowState.draft.artistCredit ?? ''}
                    onChange={(e) => updateField('artistCredit', e.target.value || undefined)}
                  />
                </div>
              ) : (
                <div className="form-field form-field--full">
                  <label htmlFor="draft-authors">
                    Author(s) <span className="field-hint">(separate with ;)</span>
                  </label>
                  <input
                    id="draft-authors"
                    type="text"
                    className="form-input"
                    placeholder="e.g. Ursula K. Le Guin"
                    value={authorsInput}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setAuthorsInput(raw);
                      const parsedAuthors = raw
                        .split(/[;,]/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      updateField('authors', parsedAuthors);
                    }}
                  />
                </div>
              )}

              {isMusic ? (
                <div className="form-field">
                  <label htmlFor="draft-barcode">Barcode</label>
                  <input
                    id="draft-barcode"
                    type="text"
                    inputMode="numeric"
                    className="form-input form-input--mono"
                    placeholder="UPC or EAN"
                    value={workflowState.draft.barcodeText ?? ''}
                    onChange={(e) => machine.updateDraft({
                      barcodeText: e.target.value || undefined,
                      barcodeFormat: undefined,
                    })}
                  />
                </div>
              ) : (
                <div className="form-field">
                  <label htmlFor="draft-isbn">ISBN</label>
                  <input
                    id="draft-isbn"
                    type="text"
                    className="form-input form-input--mono"
                    placeholder="ISBN-13 or ISBN-10"
                    value={workflowState.draft.isbn13 ?? workflowState.draft.isbn10 ?? ''}
                    onChange={(e) => updateField('isbn13', e.target.value)}
                  />
                </div>
              )}

              <div className="form-field">
                <label htmlFor="draft-date">{isMusic ? 'Release date' : 'Published'}</label>
                <input
                  id="draft-date"
                  type="text"
                  className="form-input"
                  placeholder={isMusic ? 'YYYY or YYYY-MM-DD' : 'YYYY'}
                  value={workflowState.draft.publishedDate ?? ''}
                  onChange={(e) =>
                    updateField(
                      'publishedDate',
                      e.target.value || undefined,
                    )
                  }
                />
              </div>

              {!isMusic && (
                <div className="form-field">
                  <label htmlFor="draft-publisher">Publisher</label>
                  <input
                    id="draft-publisher"
                    type="text"
                    className="form-input"
                    placeholder="Publisher"
                    value={workflowState.draft.publisher ?? ''}
                    onChange={(e) => updateField('publisher', e.target.value || undefined)}
                  />
                </div>
              )}

              <div className="form-field">
                <label htmlFor="draft-location">Location / Shelf</label>
                <input
                  id="draft-location"
                  type="text"
                  className="form-input"
                  placeholder="Shelf or box"
                  value={workflowState.draft.location ?? ''}
                  onChange={(e) =>
                    updateField('location', e.target.value || undefined)
                  }
                />
              </div>

              <div className="form-field">
                <label htmlFor="draft-format">Format</label>
                <select
                  id="draft-format"
                  className="form-select"
                  value={(isMusic ? workflowState.draft.musicFormat : workflowState.draft.format) ?? ''}
                  onChange={(e) => {
                    const value = e.target.value || undefined;
                    if (isMusic) updateField('musicFormat', value as MusicFormat | undefined);
                    else updateField('format', value as BookFormat | undefined);
                  }}
                >
                  <option value="">Select format…</option>
                  {(isMusic ? MUSIC_FORMATS : BOOK_FORMATS).map((fmt) => (
                    <option key={fmt} value={fmt}>
                      {fmt}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-field">
                <label htmlFor="draft-condition">Condition</label>
                <select
                  id="draft-condition"
                  className="form-select"
                  value={workflowState.draft.condition ?? ''}
                  onChange={(e) =>
                    updateField(
                      'condition',
                      (e.target.value as BookCondition) || undefined,
                    )
                  }
                >
                  <option value="">Select condition…</option>
                  {BOOK_CONDITIONS.map((cond) => (
                    <option key={cond} value={cond}>
                      {cond}
                    </option>
                  ))}
                </select>
              </div>

              {!isMusic && (
                <div className="form-field form-field--full">
                  <label htmlFor="draft-blurb">Blurb / Description</label>
                  <textarea
                    id="draft-blurb"
                    className="form-textarea"
                    rows={2}
                    placeholder="Back cover summary or API description…"
                    value={workflowState.draft.description ?? ''}
                    onChange={(e) => updateField('description', e.target.value || undefined)}
                  />
                </div>
              )}

              <div className="form-field form-field--full">
                <label htmlFor="draft-notes">Personal Notes</label>
                <textarea
                  id="draft-notes"
                  className="form-textarea"
                  rows={2}
                  placeholder={isMusic ? 'Pressing, packaging, etc.' : 'Signed edition, gift inscription, etc.'}
                  value={workflowState.draft.notes ?? ''}
                  onChange={(e) =>
                    updateField('notes', e.target.value || undefined)
                  }
                />
              </div>
            </div>
          </form>
        </div>

        {/* Quick Review & Save Footer */}
        <footer className="quick-review-footer">
          {!isMusic && workflowState.step === 'review' && countdownRemaining !== null && (
            <div className="auto-advance-bar">
              <span>
                {countdownPaused
                  ? 'Auto-advance paused while editing'
                  : `Auto-saving & advancing in ${countdownRemaining}s…`}
              </span>
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={() => setCountdownPaused((p) => !p)}
              >
                {countdownPaused ? (
                  <>
                    <Play size={13} aria-hidden="true" />
                    <span>Resume</span>
                  </>
                ) : (
                  <>
                    <Pause size={13} aria-hidden="true" />
                    <span>Pause</span>
                  </>
                )}
              </button>
            </div>
          )}

          <div className="quick-review-buttons">
            <button
              type="button"
              className="btn-action btn-save-next"
              onClick={() => void handleSaveAndNext()}
              disabled={
                isSaving ||
                (isMusic && (workflowState.step !== 'review' || !workflowState.images.cover))
              }
            >
              <Check size={18} aria-hidden="true" />
              <span>{isSaving ? 'Saving…' : 'Save & Next'}</span>
              <kbd className="shortcut-kbd shortcut-kbd--light">Enter</kbd>
            </button>

            <button
              type="button"
              className="btn-action btn-secondary"
              onClick={() => machine.retakeStep()}
              title="Retake previous step (R)"
            >
              <RotateCcw size={16} aria-hidden="true" />
              <span>Retake</span>
            </button>

            {!isMusic && (
              <button
                type="button"
                className="btn-action btn-secondary"
                onClick={() => machine.goToInfoPage()}
                title="Scan Copyright / Info Page for OCR"
              >
                <FileText size={16} aria-hidden="true" />
                <span>Add Info Page</span>
              </button>
            )}
          </div>
        </footer>
      </aside>
    </div>
  );
}
