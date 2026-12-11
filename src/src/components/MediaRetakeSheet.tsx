import { useEffect, useState } from 'react';
import { Camera, Loader2, Trash2, X } from 'lucide-react';
import { MEDIA_SLOT_CONFIG, type MediaSlot } from '../utils/mediaRetake';
import { useBlobUrl } from '../utils/useBlobUrl';

export interface MediaRetakeSheetProps {
  /** Slot being inspected, or null when the sheet is closed. */
  slot: MediaSlot | null;
  previewBlob?: Blob;
  busy?: boolean;
  errorMessage?: string | null;
  onClose: () => void;
  onRetake: (slot: MediaSlot) => void;
  onDelete: (slot: MediaSlot) => void;
}

/**
 * Bottom options drawer shown when a catalog image thumbnail is tapped.
 * Offers a retake (opens the camera pane) or delete for that single image.
 */
export function MediaRetakeSheet({
  slot,
  previewBlob,
  busy = false,
  errorMessage,
  onClose,
  onRetake,
  onDelete,
}: MediaRetakeSheetProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const previewUrl = useBlobUrl(slot ? previewBlob : undefined);

  useEffect(() => {
    setConfirmingDelete(false);
  }, [slot]);

  useEffect(() => {
    if (!slot) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [slot, onClose]);

  if (!slot) return null;

  const config = MEDIA_SLOT_CONFIG[slot];
  const hasImage = Boolean(previewBlob);

  return (
    <div
      className="media-sheet-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="media-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="media-sheet-title"
      >
        <div className="media-sheet-handle" aria-hidden="true" />

        <div className="media-sheet-head">
          <div>
            <p className="panel-kicker">Image Options</p>
            <h3 id="media-sheet-title" className="media-sheet-title">
              {config.label}
            </h3>
          </div>
          <button
            type="button"
            className="drawer-close-btn"
            onClick={onClose}
            aria-label="Close image options"
            disabled={busy}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="media-sheet-preview">
          {previewUrl ? (
            <img src={previewUrl} alt={`${config.label} preview`} />
          ) : (
            <span className="media-sheet-preview-empty">No image captured</span>
          )}
        </div>

        {errorMessage && (
          <p className="media-sheet-error" role="alert">
            {errorMessage}
          </p>
        )}

        {confirmingDelete ? (
          <div className="media-sheet-confirm">
            <span>Delete this image? This cannot be undone.</span>
            <div className="media-sheet-actions">
              <button
                type="button"
                className="media-sheet-btn media-sheet-btn--danger"
                onClick={() => onDelete(slot)}
                disabled={busy}
              >
                {busy ? (
                  <Loader2 size={17} className="spin-icon" aria-hidden="true" />
                ) : (
                  <Trash2 size={17} aria-hidden="true" />
                )}
                <span>{busy ? 'Deleting…' : 'Delete image'}</span>
              </button>
              <button
                type="button"
                className="media-sheet-btn"
                onClick={() => setConfirmingDelete(false)}
                disabled={busy}
              >
                Keep
              </button>
            </div>
          </div>
        ) : (
          <div className="media-sheet-actions">
            <button
              type="button"
              className="media-sheet-btn media-sheet-btn--primary"
              onClick={() => onRetake(slot)}
              disabled={busy}
            >
              <Camera size={17} aria-hidden="true" />
              <span>Retake image</span>
            </button>
            <button
              type="button"
              className="media-sheet-btn"
              onClick={() => setConfirmingDelete(true)}
              disabled={busy || !hasImage}
              title={hasImage ? undefined : 'No image to delete'}
            >
              <Trash2 size={17} aria-hidden="true" />
              <span>Delete</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
