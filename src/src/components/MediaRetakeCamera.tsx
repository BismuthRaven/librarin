import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, Flashlight, Loader2, ScanLine, X } from 'lucide-react';
import { CameraFeed } from './CameraFeed';
import {
  BarcodeClient,
  cropBarcodeRegion,
  type ConfirmedBarcode,
  type DetectedBarcode,
} from '../barcode/barcodeClient';
import { captureBestStillFrame, captureVideoFrame } from '../camera/cameraService';
import {
  STEP_ROI_PADDING,
  computeGuideCropRect,
  type GuideCropResult,
} from '../camera/roiGeometry';
import { getBookWithMedia, updateBook } from '../db/bookRepository';
import type { BookMedia, BookRecord } from '../types/book';
import type { ScanStageId } from '../types/settings';
import { logDebug } from '../utils/debugLogger';
import { parseBookBarcode, type ParsedBarcode } from '../utils/isbn';
import {
  MEDIA_FULL_MAX_DIM,
  MEDIA_SLOT_CONFIG,
  MEDIA_THUMB_MAX_DIM,
  barcodeConflictsWithBook,
  type MediaSlot,
} from '../utils/mediaRetake';
import {
  applyScannyFilter,
  createThumbnailBlob,
  enhanceColorCover,
  prepareOcrImage,
} from '../vision/filters';

export type MediaRetakeCameraProps = {
  onCancel: () => void;
  onSaved: () => void;
} & (
  | { bookId: string; slot: MediaSlot; onCapture?: never }
  | { bookId?: never; slot: 'cover'; onCapture: (full: Blob, thumb: Blob) => void }
);

interface PendingBarcodeCapture {
  imageData: ImageData;
  barcode: ConfirmedBarcode;
}

const BARCODE_SCAN_INTERVAL_MS = 220;
const BARCODE_PROXY_MAX_DIM = 480;

const SLOT_TO_STAGE: Record<MediaSlot, ScanStageId> = {
  cover: 'cover',
  barcode: 'barcode',
  blurb: 'blurb',
  infoPage: 'info_page',
};

function resolveSlotCrop(
  video: HTMLVideoElement,
  guideEl: HTMLDivElement | null,
  slot: MediaSlot,
): GuideCropResult | null {
  if (video.videoWidth <= 0 || video.videoHeight <= 0) return null;
  const stage = SLOT_TO_STAGE[slot];
  return computeGuideCropRect(
    video.getBoundingClientRect(),
    guideEl?.getBoundingClientRect() ?? null,
    video.videoWidth,
    video.videoHeight,
    STEP_ROI_PADDING[stage],
    MEDIA_SLOT_CONFIG[slot].guideMode,
  );
}

function pickBarcode(detections: DetectedBarcode[]): ConfirmedBarcode | null {
  let fallback: ConfirmedBarcode | null = null;
  for (const detection of detections) {
    const parsed: ParsedBarcode = parseBookBarcode(
      detection.text,
      detection.format,
    );
    const candidate: ConfirmedBarcode = {
      ...parsed,
      position: detection.position,
    };
    if (parsed.isbn13 || parsed.isbn10) return candidate;
    if (!fallback) fallback = candidate;
  }
  return fallback;
}

async function encodeSlotImages(
  imageData: ImageData,
  slot: MediaSlot,
): Promise<{ full: Blob; thumb: Blob }> {
  const config = MEDIA_SLOT_CONFIG[slot];
  const filtered =
    config.filter === 'scanny'
      ? applyScannyFilter(imageData)
      : config.filter === 'color-cover'
        ? enhanceColorCover(imageData)
        : prepareOcrImage(imageData);

  return {
    full: await createThumbnailBlob(
      filtered,
      MEDIA_FULL_MAX_DIM,
      config.fullMime,
      0.88,
    ),
    thumb: await createThumbnailBlob(
      filtered,
      MEDIA_THUMB_MAX_DIM,
      config.thumbMime,
      0.8,
    ),
  };
}

/**
 * Full-screen camera pane for retaking a single catalog image, modelled on the
 * guided scan page. In barcode mode it decodes continuously; a barcode whose
 * ISBN differs from the book's own ISBN requires explicit confirmation.
 */
export function MediaRetakeCamera({
  bookId,
  slot,
  onCancel,
  onSaved,
  onCapture,
}: MediaRetakeCameraProps) {
  const config = MEDIA_SLOT_CONFIG[slot];
  const isBarcodeSlot = slot === 'barcode';

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const guideFrameRef = useRef<HTMLDivElement | null>(null);
  const barcodeClientRef = useRef<BarcodeClient | null>(null);
  const busyRef = useRef(false);
  const pausedRef = useRef(false);
  const pendingRef = useRef<PendingBarcodeCapture | null>(null);
  const dismissedBarcodeRef = useRef<string | null>(null);

  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(
    isBarcodeSlot ? 'Scanning for barcode…' : null,
  );
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [torchState, setTorchState] = useState({ supported: false, enabled: false });
  const [torchToggleSeq, setTorchToggleSeq] = useState(0);

  const persistCapture = useCallback(
    async (imageData: ImageData, barcode?: ConfirmedBarcode) => {
      const sourceImage =
        barcode && imageData.width > 0 && imageData.height > 0
          ? cropBarcodeRegion(imageData, barcode.position, 16)
          : imageData;
      const { full, thumb } = await encodeSlotImages(sourceImage, slot);
      if (onCapture) {
        onCapture(full, thumb);
        return;
      }
      if (!bookId) return;
      const media: Partial<Omit<BookMedia, 'bookId'>> = {};
      media[config.imageKey] = full;
      if (config.thumbKey) {
        media[config.thumbKey] = thumb;
      }

      const changes: Partial<Omit<BookRecord, 'id' | 'createdAt'>> = {};
      if (barcode) {
        // The barcode image/text is replaced; the ISBN is deliberately untouched.
        changes.barcodeText = barcode.barcodeText;
        changes.barcodeFormat = barcode.barcodeFormat;
      }

      await updateBook(bookId, changes, { markUserEdited: false, media });
      logDebug('info', 'catalog', 'Retaken image saved', {
        bookId,
        slot,
        barcodeText: barcode?.barcodeText,
      });
    },
    [bookId, config.imageKey, config.thumbKey, onCapture, slot],
  );

  const finalizeBarcode = useCallback(
    async (
      imageData: ImageData,
      barcode: ConfirmedBarcode,
    ): Promise<'saved' | 'conflict'> => {
      if (!bookId) throw new Error('Missing catalog record for barcode retake.');
      const existing = await getBookWithMedia(bookId);
      if (existing && barcodeConflictsWithBook(existing.book, barcode)) {
        pendingRef.current = { imageData, barcode };
        setConflictOpen(true);
        setStatusText('Different ISBN detected');
        return 'conflict';
      }

      await persistCapture(imageData, barcode);
      onSaved();
      return 'saved';
    },
    [bookId, onSaved, persistCapture],
  );

  const acceptBarcode = useCallback(
    async (barcode: ConfirmedBarcode, decodedFrame: ImageData) => {
      if (busyRef.current) return;
      busyRef.current = true;
      pausedRef.current = true;
      setBusy(true);
      setErrorMsg(null);
      setStatusText('Checking barcode…');

      let keepPaused = false;
      try {
        keepPaused =
          (await finalizeBarcode(decodedFrame, barcode)) === 'conflict';
      } catch (err) {
        logDebug('error', 'catalog', 'Barcode retake failed', {
          bookId,
          error: err instanceof Error ? err.message : String(err),
        });
        setErrorMsg(
          err instanceof Error ? err.message : 'Could not save the barcode image.',
        );
        setStatusText(null);
      } finally {
        busyRef.current = false;
        setBusy(false);
        if (!keepPaused) pausedRef.current = false;
      }
    },
    [bookId, finalizeBarcode],
  );

  const acceptBarcodeRef = useRef(acceptBarcode);
  useEffect(() => {
    acceptBarcodeRef.current = acceptBarcode;
  }, [acceptBarcode]);

  // Continuous barcode decoding while the barcode camera pane is open.
  useEffect(() => {
    if (!isBarcodeSlot) return;

    const client = new BarcodeClient();
    barcodeClientRef.current = client;
    let cancelled = false;
    let timer: number | undefined;

    void client.init().catch(() => {
      if (!cancelled) {
        setErrorMsg('Barcode scanner failed to start. Try again.');
      }
    });

    const tick = async () => {
      if (cancelled) return;
      if (pausedRef.current || busyRef.current) {
        timer = window.setTimeout(() => void tick(), BARCODE_SCAN_INTERVAL_MS);
        return;
      }

      const video = videoRef.current;
      if (video && video.videoWidth > 0) {
        try {
          const crop = resolveSlotCrop(video, guideFrameRef.current, 'barcode');
          const { imageData } = captureVideoFrame(
            video,
            BARCODE_PROXY_MAX_DIM,
            crop?.sourceRect,
          );
          const confirmed = await client.scanFrame(imageData);
          if (!cancelled && confirmed) {
            if (dismissedBarcodeRef.current === confirmed.barcodeText) {
              // Same barcode the user just declined — wait for a different one.
              setStatusText('Scanning for barcode…');
            } else {
              dismissedBarcodeRef.current = null;
              setStatusText('Barcode found');
              await acceptBarcodeRef.current(confirmed, imageData);
            }
          }
        } catch {
          // Transient decode failures (e.g. empty frames) are expected.
        }
      }

      if (!cancelled) {
        timer = window.setTimeout(() => void tick(), BARCODE_SCAN_INTERVAL_MS);
      }
    };

    timer = window.setTimeout(() => void tick(), 600);

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      client.dispose();
      if (barcodeClientRef.current === client) {
        barcodeClientRef.current = null;
      }
    };
  }, [isBarcodeSlot]);

  const handleManualCapture = useCallback(async () => {
    if (busyRef.current) return;
    const video = videoRef.current;
    if (!video) return;

    busyRef.current = true;
    pausedRef.current = true;
    dismissedBarcodeRef.current = null;
    setBusy(true);
    setErrorMsg(null);
    setStatusText(isBarcodeSlot ? 'Reading barcode…' : 'Saving…');

    let keepPaused = false;
    try {
      const crop = resolveSlotCrop(video, guideFrameRef.current, slot);
      const activeStream =
        video.srcObject instanceof MediaStream ? video.srcObject : null;
      const { imageData } = await captureBestStillFrame(
        video,
        activeStream,
        MEDIA_FULL_MAX_DIM,
        undefined,
        crop ? { normalizedCrop: crop.normalizedRect } : undefined,
      );

      if (isBarcodeSlot) {
        const client = barcodeClientRef.current;
        if (!client) throw new Error('Barcode scanner is not ready yet.');
        const detections = await client.decodeFrame(imageData);
        const barcode = pickBarcode(detections);
        if (!barcode) {
          setErrorMsg('No barcode found. Hold steady and try again.');
          setStatusText('Scanning for barcode…');
          return;
        }
        client.resetDebouncer();
        keepPaused = (await finalizeBarcode(imageData, barcode)) === 'conflict';
      } else {
        await persistCapture(imageData);
        onSaved();
      }
    } catch (err) {
      logDebug('error', 'catalog', 'Manual retake capture failed', {
        bookId,
        slot,
        error: err instanceof Error ? err.message : String(err),
      });
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not capture the image.',
      );
      setStatusText(null);
    } finally {
      busyRef.current = false;
      setBusy(false);
      if (!keepPaused) pausedRef.current = false;
    }
  }, [
    bookId,
    finalizeBarcode,
    isBarcodeSlot,
    onSaved,
    persistCapture,
    slot,
  ]);

  const handleConflictCancel = useCallback(() => {
    const pending = pendingRef.current;
    if (pending) {
      // Ignore this barcode while scanning resumes, so the same frame does not
      // immediately re-open the dialog. A different barcode (or the shutter key)
      // starts a fresh attempt.
      dismissedBarcodeRef.current = pending.barcode.barcodeText;
    }
    pendingRef.current = null;
    barcodeClientRef.current?.resetDebouncer();
    setConflictOpen(false);
    setStatusText(isBarcodeSlot ? 'Scanning for barcode…' : null);
    pausedRef.current = false;
  }, [isBarcodeSlot]);

  const handleConflictKeep = useCallback(async () => {
    const pending = pendingRef.current;
    if (!pending || busyRef.current) return;

    busyRef.current = true;
    setBusy(true);
    setErrorMsg(null);
    setStatusText('Saving…');
    try {
      await persistCapture(pending.imageData, pending.barcode);
      pendingRef.current = null;
      setConflictOpen(false);
      onSaved();
    } catch (err) {
      logDebug('error', 'catalog', 'Keeping conflicting barcode failed', {
        bookId,
        error: err instanceof Error ? err.message : String(err),
      });
      setErrorMsg(
        err instanceof Error ? err.message : 'Could not save the barcode image.',
      );
      setBusy(false);
      busyRef.current = false;
      // Keep decoding paused while the confirmation stays open.
      pausedRef.current = true;
    }
  }, [bookId, onSaved, persistCapture]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if (conflictOpen) {
        handleConflictCancel();
      } else {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [conflictOpen, handleConflictCancel, onCancel]);

  return (
    <div className="retake-overlay" role="dialog" aria-modal="true" aria-label={`Retake ${config.label}`}>
      <header className="retake-header">
        <button
          type="button"
          className="retake-close-btn"
          onClick={onCancel}
          aria-label="Close retake camera"
          disabled={busy}
        >
          <X size={20} aria-hidden="true" />
        </button>
        <div className="retake-header-text">
          <p className="retake-kicker">Retake Image</p>
          <h2 className="retake-title">{config.label}</h2>
        </div>
      </header>

      <div className="retake-stage">
        <CameraFeed
          active
          guideMode={config.guideMode}
          videoRef={videoRef}
          guideFrameRef={guideFrameRef}
          hideToolbar
          onTorchStateChange={setTorchState}
          externalTorchToggleSeq={torchToggleSeq}
          statusOverlay={
            <div className="retake-hud">
              <span className="retake-pill">
                {isBarcodeSlot ? (
                  <ScanLine size={13} aria-hidden="true" />
                ) : (
                  <Camera size={13} aria-hidden="true" />
                )}
                {busy ? 'Working…' : statusText ?? config.hint}
              </span>
              {torchState.supported && (
                <button
                  type="button"
                  className={`hud-icon-btn ${torchState.enabled ? 'is-active' : ''}`}
                  aria-label={torchState.enabled ? 'Turn off flashlight' : 'Turn on flashlight'}
                  aria-pressed={torchState.enabled}
                  onClick={() => setTorchToggleSeq((seq) => seq + 1)}
                >
                  <Flashlight size={17} aria-hidden="true" />
                </button>
              )}
            </div>
          }
        />
      </div>

      {errorMsg && (
        <p className="retake-error" role="alert">
          {errorMsg}
        </p>
      )}

      <footer className="retake-controls">
        <p className="retake-hint">{config.hint}</p>
        <button
          type="button"
          className="retake-shutter"
          onClick={() => void handleManualCapture()}
          disabled={busy}
          aria-label={`Capture ${config.label}`}
        >
          {busy ? (
            <Loader2 size={24} className="spin-icon" aria-hidden="true" />
          ) : (
            <Camera size={24} aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="retake-cancel-btn"
          onClick={onCancel}
          disabled={busy}
        >
          Cancel
        </button>
      </footer>

      {conflictOpen && (
        <div className="retake-confirm-backdrop" role="presentation">
          <div
            className="retake-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="retake-confirm-title"
            aria-describedby="retake-confirm-body"
          >
            <h3 id="retake-confirm-title" className="retake-confirm-title">
              Keep this barcode with this item?
            </h3>
            <p id="retake-confirm-body" className="retake-confirm-body">
              The ISBN will not be changed.
            </p>
            <div className="retake-confirm-actions">
              <button
                type="button"
                className="media-sheet-btn media-sheet-btn--primary"
                onClick={() => void handleConflictKeep()}
                disabled={busy}
              >
                {busy ? (
                  <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                ) : null}
                <span>Keep barcode</span>
              </button>
              <button
                type="button"
                className="media-sheet-btn"
                onClick={handleConflictCancel}
                disabled={busy}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
