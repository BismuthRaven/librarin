import {
  clampPixelRect,
  mapNormalizedRoiToStill,
  type NormalizedRect,
  type PixelRect,
} from './roiGeometry';

export type CameraErrorCode =
  | 'insecure-context'
  | 'unsupported'
  | 'permission-denied'
  | 'not-found'
  | 'in-use'
  | 'overconstrained'
  | 'unknown';

export class CameraAccessError extends Error {
  readonly code: CameraErrorCode;

  constructor(code: CameraErrorCode, message: string) {
    super(message);
    this.name = 'CameraAccessError';
    this.code = code;
  }
}

interface TorchCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
}

interface TorchConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
}

/**
 * Best-effort request for continuous autofocus on supported camera tracks
 * (e.g. Android Chrome). Silently no-ops on unsupported browsers.
 */
async function enableContinuousAutofocus(stream: MediaStream): Promise<void> {
  const track = stream.getVideoTracks()[0];
  if (
    !track ||
    typeof track.getCapabilities !== 'function' ||
    typeof track.applyConstraints !== 'function'
  ) {
    return;
  }

  try {
    const capabilities = track.getCapabilities() as TorchCapabilities;
    if (
      Array.isArray(capabilities.focusMode) &&
      capabilities.focusMode.includes('continuous')
    ) {
      const constraint: TorchConstraintSet = { focusMode: 'continuous' };
      await track.applyConstraints({ advanced: [constraint] });
    }
  } catch {
    // Ignore unsupported or transient focus constraint errors.
  }
}

export function classifyCameraError(err: unknown): CameraAccessError {
  if (err instanceof CameraAccessError) {
    return err;
  }

  if (typeof window !== 'undefined' && !window.isSecureContext) {
    return new CameraAccessError(
      'insecure-context',
      'Camera access requires a secure context (HTTPS or localhost).',
    );
  }

  const name =
    err && typeof err === 'object' && 'name' in err
      ? String((err as { name: unknown }).name)
      : '';
  const message =
    err instanceof Error ? err.message : 'Unable to access camera.';

  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return new CameraAccessError(
        'permission-denied',
        'Camera permission was denied. Allow camera access in your browser settings and try again.',
      );
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return new CameraAccessError(
        'not-found',
        'No camera was found on this device. Connect a webcam and try again.',
      );
    case 'NotReadableError':
    case 'TrackStartError':
      return new CameraAccessError(
        'in-use',
        'The camera is currently in use by another application or tab.',
      );
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return new CameraAccessError(
        'overconstrained',
        'The selected camera does not support the requested video settings.',
      );
    default:
      return new CameraAccessError('unknown', message);
  }
}

export async function listVideoDevices(): Promise<MediaDeviceInfo[]> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== 'function'
  ) {
    return [];
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((device) => device.kind === 'videoinput');
}

export async function startCameraStream(
  deviceId?: string,
): Promise<MediaStream> {
  if (typeof window !== 'undefined' && !window.isSecureContext) {
    throw new CameraAccessError(
      'insecure-context',
      'Camera access requires HTTPS or localhost.',
    );
  }

  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    throw new CameraAccessError(
      'unsupported',
      'This browser does not support camera access (MediaDevices.getUserMedia).',
    );
  }

  const constraintAttempts: MediaStreamConstraints[] = [];

  if (deviceId) {
    constraintAttempts.push(
      {
        video: {
          deviceId: { exact: deviceId },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      },
      {
        video: {
          deviceId: { exact: deviceId },
        },
        audio: false,
      },
    );
  } else {
    constraintAttempts.push(
      {
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      },
      {
        video: {
          facingMode: { ideal: 'environment' },
        },
        audio: false,
      },
    );
  }

  // Final fallback to default video constraints if preferred resolution or saved deviceId fails.
  constraintAttempts.push({ video: true, audio: false });

  let lastError: unknown;

  for (const constraints of constraintAttempts) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      await enableContinuousAutofocus(stream);
      return stream;
    } catch (err) {
      lastError = err;
      const classified = classifyCameraError(err);
      if (
        classified.code === 'permission-denied' ||
        classified.code === 'in-use' ||
        classified.code === 'insecure-context' ||
        classified.code === 'unsupported'
      ) {
        throw classified;
      }
    }
  }

  throw classifyCameraError(lastError);
}

export function getTorchSupport(stream: MediaStream | null): boolean {
  if (!stream) return false;
  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.getCapabilities !== 'function') {
    return false;
  }

  try {
    const capabilities = track.getCapabilities() as TorchCapabilities;
    return Boolean(capabilities.torch);
  } catch {
    return false;
  }
}

export async function setTorch(
  stream: MediaStream | null,
  enabled: boolean,
): Promise<boolean> {
  if (!stream || !getTorchSupport(stream)) {
    return false;
  }

  const track = stream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') {
    return false;
  }

  try {
    const constraint: TorchConstraintSet = { torch: enabled };
    await track.applyConstraints({ advanced: [constraint] });
    return true;
  } catch {
    return false;
  }
}

export function stopCameraStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore tracks that are already stopped.
    }
  }
}

const wakeLockCleanupMap = new WeakMap<WakeLockSentinel, () => void>();

export async function acquireWakeLock(): Promise<WakeLockSentinel | null> {
  if (
    typeof navigator === 'undefined' ||
    typeof document === 'undefined' ||
    !('wakeLock' in navigator) ||
    !navigator.wakeLock ||
    typeof navigator.wakeLock.request !== 'function'
  ) {
    return null;
  }

  try {
    let currentSentinel = await navigator.wakeLock.request('screen');
    let manuallyReleased = false;

    const handleVisibilityChange = async () => {
      if (manuallyReleased || document.visibilityState !== 'visible') {
        return;
      }
      try {
        currentSentinel = await navigator.wakeLock.request('screen');
        attachReleaseHook(currentSentinel);
      } catch {
        // Ignore transient re-acquisition failures when returning to foreground.
      }
    };

    const cleanup = () => {
      manuallyReleased = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };

    const attachReleaseHook = (sentinel: WakeLockSentinel) => {
      wakeLockCleanupMap.set(sentinel, cleanup);
      const originalRelease = sentinel.release.bind(sentinel);
      try {
        sentinel.release = async () => {
          cleanup();
          return originalRelease();
        };
      } catch {
        // Some browsers may expose a non-writable release property; callers can use releaseWakeLock().
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    attachReleaseHook(currentSentinel);

    return currentSentinel;
  } catch {
    return null;
  }
}

export async function releaseWakeLock(
  sentinel: WakeLockSentinel | null,
): Promise<void> {
  if (!sentinel) return;
  const cleanup = wakeLockCleanupMap.get(sentinel);
  if (cleanup) {
    cleanup();
    wakeLockCleanupMap.delete(sentinel);
  }
  try {
    if (!sentinel.released) {
      await sentinel.release();
    }
  } catch {
    // Ignore errors if already released by the browser.
  }
}

export function captureVideoFrame(
  video: HTMLVideoElement,
  maxDimension?: number,
  cropRect?: PixelRect,
): { imageData: ImageData; canvas: HTMLCanvasElement } {
  const videoWidth = video.videoWidth;
  const videoHeight = video.videoHeight;

  if (videoWidth <= 0 || videoHeight <= 0) {
    throw new Error('Video stream has no active frame dimensions yet.');
  }

  const crop = cropRect
    ? clampPixelRect(cropRect, videoWidth, videoHeight)
    : null;
  const srcWidth = crop ? crop.width : videoWidth;
  const srcHeight = crop ? crop.height : videoHeight;

  let targetWidth = srcWidth;
  let targetHeight = srcHeight;

  if (
    maxDimension &&
    maxDimension > 0 &&
    Math.max(srcWidth, srcHeight) > maxDimension
  ) {
    const scale = maxDimension / Math.max(srcWidth, srcHeight);
    targetWidth = Math.max(1, Math.round(srcWidth * scale));
    targetHeight = Math.max(1, Math.round(srcHeight * scale));
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;

  const ctx =
    canvas.getContext('2d', { willReadFrequently: true }) ??
    canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context.');
  }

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
  const imageData = ctx.getImageData(0, 0, targetWidth, targetHeight);

  return { imageData, canvas };
}

interface ImageCaptureInstance {
  takePhoto(): Promise<Blob>;
}

interface ImageCaptureConstructor {
  new (track: MediaStreamTrack): ImageCaptureInstance;
}

function getImageCaptureConstructor(): ImageCaptureConstructor | null {
  const ctor = (globalThis as { ImageCapture?: unknown }).ImageCapture;
  return typeof ctor === 'function' ? (ctor as ImageCaptureConstructor) : null;
}

function getActiveVideoTrack(
  stream: MediaStream | null,
): MediaStreamTrack | null {
  if (!stream) return null;
  const track = stream.getVideoTracks()[0];
  if (!track) return null;
  if ('readyState' in track && track.readyState === 'ended') {
    return null;
  }
  return track;
}

export function isImageCaptureSupported(stream: MediaStream | null): boolean {
  return Boolean(getImageCaptureConstructor() && getActiveVideoTrack(stream));
}

async function decodePhotoBlobToImageData(
  blob: Blob,
  maxDimension?: number,
  cropOptions?: {
    normalizedCrop: NormalizedRect;
    previewWidth: number;
    previewHeight: number;
  },
): Promise<ImageData> {
  if (typeof createImageBitmap !== 'function') {
    throw new Error('createImageBitmap is unavailable.');
  }

  const bitmap = await createImageBitmap(blob);
  try {
    const bitmapWidth = bitmap.width;
    const bitmapHeight = bitmap.height;
    if (bitmapWidth <= 0 || bitmapHeight <= 0) {
      throw new Error('Decoded photo bitmap has empty dimensions.');
    }

    const stillCrop = cropOptions
      ? mapNormalizedRoiToStill(
          cropOptions.normalizedCrop,
          cropOptions.previewWidth,
          cropOptions.previewHeight,
          bitmapWidth,
          bitmapHeight,
        )
      : null;

    const srcWidth = stillCrop ? stillCrop.width : bitmapWidth;
    const srcHeight = stillCrop ? stillCrop.height : bitmapHeight;

    let targetWidth = srcWidth;
    let targetHeight = srcHeight;
    if (
      maxDimension &&
      maxDimension > 0 &&
      Math.max(srcWidth, srcHeight) > maxDimension
    ) {
      const scale = maxDimension / Math.max(srcWidth, srcHeight);
      targetWidth = Math.max(1, Math.round(srcWidth * scale));
      targetHeight = Math.max(1, Math.round(srcHeight * scale));
    }

    const drawToContext = (
      ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    ) => {
      if (stillCrop) {
        ctx.drawImage(
          bitmap,
          stillCrop.x,
          stillCrop.y,
          stillCrop.width,
          stillCrop.height,
          0,
          0,
          targetWidth,
          targetHeight,
        );
      } else {
        ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
      }
      return ctx.getImageData(0, 0, targetWidth, targetHeight);
    };

    if (typeof OffscreenCanvas !== 'undefined') {
      const canvas = new OffscreenCanvas(targetWidth, targetHeight);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        throw new Error('Could not initialize OffscreenCanvas 2D context.');
      }
      return drawToContext(ctx);
    }

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx =
        canvas.getContext('2d', { willReadFrequently: true }) ??
        canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Could not initialize 2D canvas context.');
      }
      return drawToContext(ctx);
    }

    throw new Error('No Canvas implementation available to decode photo.');
  } finally {
    bitmap.close?.();
  }
}

export interface StillCaptureResult {
  imageData: ImageData;
  source: 'takePhoto' | 'video';
}

export interface StillCaptureOptions {
  normalizedCrop?: NormalizedRect;
}

const DEFAULT_TAKE_PHOTO_TIMEOUT_MS = 1500;

/**
 * Captures the highest-quality still frame available: uses hardware
 * ImageCapture.takePhoto() when supported, falling back cleanly to
 * captureVideoFrame() on unsupported browsers (e.g. iOS Safari) or errors.
 */
export async function captureBestStillFrame(
  video: HTMLVideoElement,
  stream: MediaStream | null,
  maxDimension = 2400,
  timeoutMs = DEFAULT_TAKE_PHOTO_TIMEOUT_MS,
  options?: StillCaptureOptions,
): Promise<StillCaptureResult> {
  const ImageCaptureCtor = getImageCaptureConstructor();
  const track = getActiveVideoTrack(stream);
  const normalizedCrop = options?.normalizedCrop;

  if (ImageCaptureCtor && track) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const capturer = new ImageCaptureCtor(track);
      const photoBlob = await Promise.race<Blob>([
        capturer.takePhoto(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('ImageCapture.takePhoto timed out')),
            timeoutMs,
          );
        }),
      ]);
      const imageData = await decodePhotoBlobToImageData(
        photoBlob,
        maxDimension,
        normalizedCrop
          ? {
              normalizedCrop,
              previewWidth: video.videoWidth,
              previewHeight: video.videoHeight,
            }
          : undefined,
      );
      return { imageData, source: 'takePhoto' };
    } catch {
      // Fall back to video stream frame capture
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  const videoCrop =
    normalizedCrop && video.videoWidth > 0 && video.videoHeight > 0
      ? mapNormalizedRoiToStill(
          normalizedCrop,
          video.videoWidth,
          video.videoHeight,
          video.videoWidth,
          video.videoHeight,
        )
      : undefined;
  const { imageData } = captureVideoFrame(video, maxDimension, videoCrop);
  return { imageData, source: 'video' };
}
