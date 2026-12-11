import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  BookOpen,
  ExternalLink,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import { MediaRetakeCamera } from './MediaRetakeCamera';
import { MediaRetakeSheet } from './MediaRetakeSheet';
import {
  clearBookMedia,
  createBook,
  getBookWithMedia,
  getSettings,
  updateBook,
} from '../db/bookRepository';
import { enrichBook } from '../enrichment/enrichmentService';
import { applyMusicBrainzMatch, lookupMusicBrainzRelease } from '../enrichment/musicBrainzClient';
import { getCatalogKind, MUSIC_FORMATS } from '../types/book';
import type {
  BookCondition,
  BookFormat,
  BookMedia,
  BookRecord,
  CatalogKind,
  EnrichmentStatus,
  MusicFormat,
  RatingSource,
  ReadStatus,
} from '../types/book';
import { MEDIA_SLOT_CONFIG, type MediaSlot } from '../utils/mediaRetake';
import { useBlobUrl } from '../utils/useBlobUrl';

export interface BookEditDrawerProps {
  /** Book ID to edit, `'new'` for creating a book manually, or `null` when closed. */
  bookId: string | 'new' | null;
  mediaType?: CatalogKind;
  onClose: () => void;
  onSaved: (book: BookRecord) => void;
  /** Fired when stored images are retaken or deleted so catalog thumbnails stay fresh. */
  onMediaChanged?: () => void;
}

type DrawerTab = 'bibliographic' | 'classification' | 'physical' | 'media';

const BOOK_FORMATS: BookFormat[] = [
  'Hardcover',
  'Paperback',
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

const READ_STATUSES: ReadStatus[] = ['Unread', 'Reading', 'Read', 'DNF'];

const RATING_SOURCES: { value: RatingSource; label: string }[] = [
  { value: 'custom_api', label: 'Custom API' },
  { value: 'google_books', label: 'Google Books' },
  { value: 'open_library', label: 'Open Library' },
];

function createEmptyDraft(mediaType?: CatalogKind): BookRecord {
  const now = new Date().toISOString();
  return {
    id: '',
    mediaType,
    title: '',
    authors: [],
    genres: [],
    tags: [],
    identifiers: {},
    readStatus: 'Unread',
    copyCount: 1,
    enrichmentStatus: 'manual',
    userEditedFields: [],
    createdAt: now,
    updatedAt: now,
  };
}

function normalizeList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseIdentifiersText(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim();
    if (key && value) {
      result[key] = value;
    }
  }
  return result;
}

function formatIdentifiersText(identifiers: Record<string, string>): string {
  return Object.entries(identifiers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');
}

function sanitizeOptionalNumber(raw: string, integer = false): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return undefined;
  return integer ? Math.round(num) : num;
}

function areArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
}

function areRecordsEqual(
  a: Record<string, string>,
  b: Record<string, string>,
): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  if (!areArraysEqual(aKeys, bKeys)) return false;
  return aKeys.every((k) => a[k] === b[k]);
}

function MediaPreviewCard({
  slot,
  blob,
  onSelect,
}: {
  slot: MediaSlot;
  blob?: Blob;
  onSelect: (slot: MediaSlot) => void;
}) {
  const url = useBlobUrl(blob);
  const label = MEDIA_SLOT_CONFIG[slot].label;

  return (
    <button
      type="button"
      className={`drawer-media-card ${url ? '' : 'is-empty'}`.trim()}
      onClick={() => onSelect(slot)}
      aria-label={`Manage ${label} image`}
      title={`Tap to retake or delete the ${label} image`}
    >
      <span className="drawer-media-frame">
        {url ? (
          <img src={url} alt={label} />
        ) : (
          <span className="drawer-media-empty">
            <ImageIcon size={20} aria-hidden="true" />
            <span>No image</span>
          </span>
        )}
      </span>
      <span className="drawer-media-label">{label}</span>
    </button>
  );
}

export function BookEditDrawer({
  bookId,
  mediaType,
  onClose,
  onSaved,
  onMediaChanged,
}: BookEditDrawerProps) {
  const isOpen = bookId !== null;
  const isNew = bookId === 'new';
  const newKind = isNew ? mediaType : undefined;

  const [activeTab, setActiveTab] = useState<DrawerTab>('bibliographic');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const [originalBook, setOriginalBook] = useState<BookRecord | null>(null);
  const [draft, setDraft] = useState<BookRecord>(createEmptyDraft);
  const [media, setMedia] = useState<BookMedia | undefined>(undefined);
  const [coverChanged, setCoverChanged] = useState(false);
  const isMusic = isNew ? newKind === 'music' : getCatalogKind(draft) === 'music';
  const musicLookup = useRef<AbortController | null>(null);
  const [lookingUpMusic, setLookingUpMusic] = useState(false);

  // Catalog image controls (tap a thumbnail → bottom sheet → retake/delete)
  const [mediaSheetSlot, setMediaSheetSlot] = useState<MediaSlot | null>(null);
  const [retakeSlot, setRetakeSlot] = useState<MediaSlot | null>(null);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);

  // Text-backed inputs for comma/line separated fields
  const [authorsText, setAuthorsText] = useState('');
  const [genresText, setGenresText] = useState('');
  const [tagDraft, setTagDraft] = useState('');
  const [identifiersText, setIdentifiersText] = useState('');

  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    setActiveTab('bibliographic');
    setErrorMsg(null);
    setStatusMsg(null);
    setTagDraft('');
    setMediaSheetSlot(null);
    setRetakeSlot(null);
    setMediaBusy(false);
    setMediaError(null);
    setCoverChanged(false);
    setLookingUpMusic(false);
    const cancelLookup = () => {
      musicLookup.current?.abort();
      musicLookup.current = null;
    };

    if (isNew) {
      const empty = createEmptyDraft(newKind);
      setOriginalBook(null);
      setDraft(empty);
      setMedia(undefined);
      setAuthorsText('');
      setGenresText('');
      setIdentifiersText('');
      setLoading(false);
      const focusTimer = setTimeout(() => titleInputRef.current?.focus(), 0);
      return () => {
        clearTimeout(focusTimer);
        cancelLookup();
      };
    }

    let cancelled = false;
    setLoading(true);
    setOriginalBook(null);

    getBookWithMedia(bookId)
      .then((res) => {
        if (cancelled) return;
        if (!res) {
          setErrorMsg('Item not found in catalog.');
          setLoading(false);
          return;
        }
        setOriginalBook(res.book);
        setDraft(res.book);
        setMedia(res.media);
        setAuthorsText(res.book.authors.join(', '));
        setGenresText(res.book.genres.join(', '));
        setIdentifiersText(formatIdentifiersText(res.book.identifiers ?? {}));
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(
          err instanceof Error ? err.message : 'Failed to load media details.',
        );
        setLoading(false);
      });

    return () => {
      cancelled = true;
      cancelLookup();
    };
  }, [bookId, isNew, isOpen, newKind]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Let the image sheet/camera overlays own Escape while they are open.
      if (mediaSheetSlot || retakeSlot) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose, mediaSheetSlot, retakeSlot]);

  if (!isOpen) {
    return null;
  }

  const updateField = <K extends keyof BookRecord>(
    key: K,
    value: BookRecord[K],
  ) => {
    if (isMusic && key === 'barcodeText') {
      musicLookup.current?.abort();
      musicLookup.current = null;
      setLookingUpMusic(false);
      setStatusMsg(null);
    }
    setDraft((prev) => {
      const next = { ...prev, [key]: value };
      if (isMusic) {
        if (!prev.userEditedFields.includes(key)) next.userEditedFields = [...prev.userEditedFields, key];
        if (key === 'barcodeText' && prev.barcodeText?.trim() !== next.barcodeText?.trim()) {
          next.barcodeFormat = undefined;
          const { musicbrainz: _, ...identifiers } = prev.identifiers;
          next.identifiers = identifiers;
        }
      }
      return next;
    });
  };

  const addTag = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    setDraft((prev) => {
      if (prev.tags.includes(clean)) return prev;
      return { ...prev, tags: [...prev.tags, clean] };
    });
    setTagDraft('');
  };

  const removeTag = (tag: string) => {
    setDraft((prev) => ({
      ...prev,
      tags: prev.tags.filter((t) => t !== tag),
    }));
  };

  const handleTagKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addTag(tagDraft);
    }
  };

  const buildMergedDraft = (): BookRecord => {
    const pendingTag = tagDraft.trim();
    const tags =
      pendingTag && !draft.tags.includes(pendingTag)
        ? [...draft.tags, pendingTag]
        : draft.tags;

    return {
      ...draft,
      mediaType: isNew ? newKind : draft.mediaType,
      title: draft.title.trim(),
      subtitle: draft.subtitle?.trim() || undefined,
      authors: normalizeList(authorsText),
      genres: normalizeList(genresText),
      tags,
      identifiers: isMusic ? draft.identifiers : parseIdentifiersText(identifiersText),
      artistCredit: draft.artistCredit?.trim() || undefined,
      series: draft.series?.trim() || undefined,
      publisher: draft.publisher?.trim() || undefined,
      publishedDate: draft.publishedDate?.trim() || undefined,
      edition: draft.edition?.trim() || undefined,
      language: draft.language?.trim() || undefined,
      description: draft.description?.trim() || undefined,
      isbn13: draft.isbn13?.trim() || undefined,
      isbn10: draft.isbn10?.trim() || undefined,
      barcodeText: draft.barcodeText?.trim() || undefined,
      externalUrl: draft.externalUrl?.trim() || undefined,
      location: draft.location?.trim() || undefined,
      lentTo: draft.lentTo?.trim() || undefined,
      notes: draft.notes?.trim() || undefined,
      copyCount: Math.max(1, draft.copyCount || 1),
    };
  };

  const handleSave = async () => {
    const next = buildMergedDraft();
    if (!next.title) {
      setErrorMsg('Title is required.');
      setActiveTab('bibliographic');
      return;
    }

    musicLookup.current?.abort();
    musicLookup.current = null;
    setLookingUpMusic(false);
    setSaving(true);
    setErrorMsg(null);
    setStatusMsg(null);

    try {
      if (isNew) {
        const created = await createBook({
          ...next,
          enrichmentStatus: next.enrichmentStatus || 'manual',
          userEditedFields: isMusic ? next.userEditedFields : ['title'],
        }, coverChanged ? { coverImage: media?.coverImage, coverThumb: media?.coverThumb } : undefined);
        onSaved(created);
        onClose();
        return;
      }

      if (!originalBook) {
        setErrorMsg('Original media record is missing.');
        setSaving(false);
        return;
      }

      // Compute only fields actually changed by the user so userEditedFields stays accurate
      const changes: Partial<Omit<BookRecord, 'id' | 'createdAt'>> = {};
      const editableKeys: Array<keyof Omit<BookRecord, 'id' | 'createdAt' | 'updatedAt' | 'userEditedFields'>> = [
        'isbn13',
        'isbn10',
        'barcodeText',
        'barcodeFormat',
        'title',
        'artistCredit',
        'musicFormat',
        'subtitle',
        'authors',
        'series',
        'seriesIndex',
        'publisher',
        'publishedDate',
        'edition',
        'language',
        'pageCount',
        'description',
        'genres',
        'tags',
        'ratingExternal',
        'ratingCount',
        'ratingSource',
        'identifiers',
        'externalUrl',
        'location',
        'format',
        'condition',
        'readStatus',
        'personalRating',
        'lentTo',
        'notes',
        'copyCount',
        'ocrRawText',
        'enrichmentStatus',
      ];

      for (const key of editableKeys) {
        const prevVal = originalBook[key];
        const nextVal = next[key];
        if (Array.isArray(prevVal) && Array.isArray(nextVal)) {
          if (!areArraysEqual(prevVal, nextVal)) {
            (changes as Record<string, unknown>)[key] = nextVal;
          }
        } else if (
          key === 'identifiers' &&
          typeof prevVal === 'object' &&
          typeof nextVal === 'object'
        ) {
          if (
            !areRecordsEqual(
              (prevVal as Record<string, string>) ?? {},
              (nextVal as Record<string, string>) ?? {},
            )
          ) {
            changes.identifiers = nextVal as Record<string, string>;
          }
        } else if (prevVal !== nextVal) {
          (changes as Record<string, unknown>)[key] = nextVal;
        }
      }

      if (isMusic) {
        changes.userEditedFields = [
          ...next.userEditedFields,
          ...Object.keys(changes).filter((key) => key === 'genres' || key === 'tags'),
        ];
      }
      const updated = await updateBook(originalBook.id, changes, {
        markUserEdited: !isMusic,
        mediaType: getCatalogKind(originalBook),
        media: coverChanged ? { coverImage: media?.coverImage, coverThumb: media?.coverThumb } : undefined,
      });

      if (updated) {
        setOriginalBook(updated);
        setDraft(updated);
        onSaved(updated);
        onClose();
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to save media changes.',
      );
    } finally {
      setSaving(false);
    }
  };

  const handleRerunEnrichment = async () => {
    if (isNew || !originalBook || getCatalogKind(originalBook) !== 'books') return;
    setEnriching(true);
    setErrorMsg(null);
    setStatusMsg(null);

    try {
      const current = buildMergedDraft();
      const settings = await getSettings();
      const result = await enrichBook(current, settings);

      const saved = await updateBook(
        originalBook.id,
        {
          ...result.fields,
          enrichmentStatus: result.status,
        },
        { markUserEdited: false, mediaType: 'books' },
      );

      if (saved) {
        setOriginalBook(saved);
        setDraft(saved);
        setAuthorsText(saved.authors.join(', '));
        setGenresText(saved.genres.join(', '));
        setIdentifiersText(formatIdentifiersText(saved.identifiers ?? {}));
        onSaved(saved);
        setStatusMsg(`Enrichment complete (${saved.enrichmentStatus}).`);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Metadata enrichment failed.',
      );
    } finally {
      setEnriching(false);
    }
  };

  const handleMusicLookup = async () => {
    if (!isMusic || musicLookup.current) return;
    const controller = new AbortController();
    musicLookup.current = controller;
    setLookingUpMusic(true);
    setStatusMsg(null);
    const result = await lookupMusicBrainzRelease(draft.barcodeText ?? '', { signal: controller.signal });
    if (musicLookup.current !== controller) return;
    musicLookup.current = null;
    setLookingUpMusic(false);

    switch (result.status) {
      case 'match':
        setDraft((current) => applyMusicBrainzMatch(current, result));
        setStatusMsg('MusicBrainz release found. Only blank, unedited fields were filled.');
        break;
      case 'invalid_barcode':
        setStatusMsg('Enter a complete retail barcode (8, 12, or 13 digits).');
        break;
      case 'no_match':
        setStatusMsg('No exact MusicBrainz match for a vinyl, cassette, or CD release.');
        break;
      case 'ambiguous':
        setStatusMsg('Several MusicBrainz releases share this barcode. No details were applied.');
        break;
      case 'unavailable':
        setStatusMsg('MusicBrainz lookup is unavailable. Try again later or continue manually.');
        break;
    }
  };

  const refreshMediaAfterChange = async () => {
    if (isNew) return;
    const res = await getBookWithMedia(bookId);
    if (!res) return;
    setMedia(res.media);
    // Keep barcode fields in the open draft in sync so a later "Save Changes"
    // cannot overwrite a freshly retaken barcode with the stale value.
    setOriginalBook((prev) =>
      prev
        ? {
            ...prev,
            barcodeText: res.book.barcodeText,
            barcodeFormat: res.book.barcodeFormat,
          }
        : prev,
    );
    setDraft((prev) => ({
      ...prev,
      barcodeText: res.book.barcodeText,
      barcodeFormat: res.book.barcodeFormat,
    }));
    onMediaChanged?.();
  };

  const handleDeleteMedia = async (slot: MediaSlot) => {
    if (isMusic && slot === 'cover') {
      setMedia((previous) => previous && { ...previous, coverImage: undefined, coverThumb: undefined });
      setCoverChanged(true);
      setMediaSheetSlot(null);
      setStatusMsg('Image removed from the draft. Save changes to keep the removal.');
      return;
    }
    if (isNew) return;
    const config = MEDIA_SLOT_CONFIG[slot];
    const keys: (keyof Omit<BookMedia, 'bookId'>)[] = [config.imageKey];
    if (config.thumbKey) keys.push(config.thumbKey);

    setMediaBusy(true);
    setMediaError(null);
    try {
      await clearBookMedia(bookId, keys);
      await refreshMediaAfterChange();
      setMediaSheetSlot(null);
      setStatusMsg(`Deleted the ${config.label.toLowerCase()} image.`);
    } catch (err) {
      setMediaError(
        err instanceof Error ? err.message : 'Failed to delete the image.',
      );
    } finally {
      setMediaBusy(false);
    }
  };

  const handleMediaSaved = async () => {
    setRetakeSlot(null);
    setMediaError(null);
    await refreshMediaAfterChange();
    setStatusMsg('Image updated.');
  };

  const getSlotPreviewBlob = (slot: MediaSlot | null): Blob | undefined => {
    if (!slot || !media) return undefined;
    const config = MEDIA_SLOT_CONFIG[slot];
    return media[config.imageKey] ?? (config.thumbKey ? media[config.thumbKey] : undefined);
  };

  const editedCount = draft.userEditedFields.length;

  return (
    <>
    <div
      className="drawer-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        className="book-edit-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="drawer-title"
      >
        <header className="drawer-header">
          <div className="drawer-header-text">
            <p className="panel-kicker">
              {isNew ? 'Manual Entry' : 'Catalog Record'}
            </p>
            <h2 id="drawer-title" className="drawer-title">
              {isNew
                ? isMusic ? 'Add Audio Manually' : 'Add Book Manually'
                : draft.title || (isMusic ? 'Untitled Release' : 'Untitled Book')}
            </h2>
            {!isNew && !isMusic && (
              <p className="drawer-subtitle">
                Status:{' '}
                <span className={`enrichment-pill enrichment-pill--${draft.enrichmentStatus}`}>
                  {draft.enrichmentStatus}
                </span>
                {editedCount > 0 && (
                  <span className="drawer-edited-hint">
                    {' '}
                    · {editedCount} user-locked field{editedCount === 1 ? '' : 's'}
                  </span>
                )}
              </p>
            )}
          </div>
          <button
            type="button"
            className="drawer-close-btn"
            onClick={onClose}
            aria-label="Close drawer"
          >
            <X size={20} aria-hidden="true" />
          </button>
        </header>

        <nav className="drawer-tabs" role="tablist" aria-label="Media details sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'bibliographic'}
            className={`drawer-tab ${activeTab === 'bibliographic' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('bibliographic')}
          >
            {isMusic ? 'Release' : 'Bibliographic'}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'classification'}
            className={`drawer-tab ${activeTab === 'classification' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('classification')}
          >
            Classification
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'physical'}
            className={`drawer-tab ${activeTab === 'physical' ? 'is-active' : ''}`}
            onClick={() => setActiveTab('physical')}
          >
            Physical &amp; Personal
          </button>
          {(!isNew || isMusic) && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'media'}
              className={`drawer-tab ${activeTab === 'media' ? 'is-active' : ''}`}
              onClick={() => setActiveTab('media')}
            >
              {isMusic ? 'Artwork' : 'Images & OCR'}
            </button>
          )}
        </nav>

        <div className="drawer-body">
          {errorMsg && (
            <div className="drawer-alert drawer-alert--error" role="alert">
              {errorMsg}
            </div>
          )}
          {statusMsg && (
            <div className="drawer-alert drawer-alert--info" role="status">
              {statusMsg}
            </div>
          )}

          {loading ? (
            <div className="drawer-loading">
              <Loader2 size={22} className="spin-icon" aria-hidden="true" />
              <span>Loading media record…</span>
            </div>
          ) : (isNew || originalBook?.id === bookId) && (
            <>
              {activeTab === 'bibliographic' && (
                <div className="form-grid">
                  <div className="form-field form-field--full">
                    <label htmlFor="edit-title">Title *</label>
                    <input
                      ref={titleInputRef}
                      id="edit-title"
                      type="text"
                      className="form-input"
                      value={draft.title}
                      onChange={(e) => updateField('title', e.target.value)}
                    />
                  </div>

                  {isMusic ? (
                    <div className="form-field form-field--full">
                      <label htmlFor="edit-artist-credit">Artist Credit</label>
                      <input
                        id="edit-artist-credit"
                        className="form-input"
                        value={draft.artistCredit ?? ''}
                        onChange={(e) => updateField('artistCredit', e.target.value)}
                      />
                    </div>
                  ) : <>
                  <div className="form-field form-field--full">
                    <label htmlFor="edit-subtitle">Subtitle</label>
                    <input
                      id="edit-subtitle"
                      type="text"
                      className="form-input"
                      value={draft.subtitle ?? ''}
                      onChange={(e) => updateField('subtitle', e.target.value)}
                    />
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-authors">
                      Authors <span className="field-hint">(comma-separated)</span>
                    </label>
                    <input
                      id="edit-authors"
                      type="text"
                      className="form-input"
                      value={authorsText}
                      onChange={(e) => setAuthorsText(e.target.value)}
                      placeholder="e.g. Frank Herbert, Brian Herbert"
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-series">Series</label>
                    <input
                      id="edit-series"
                      type="text"
                      className="form-input"
                      value={draft.series ?? ''}
                      onChange={(e) => updateField('series', e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-series-index">Series Index</label>
                    <input
                      id="edit-series-index"
                      type="number"
                      step="any"
                      className="form-input"
                      value={draft.seriesIndex ?? ''}
                      onChange={(e) =>
                        updateField(
                          'seriesIndex',
                          sanitizeOptionalNumber(e.target.value),
                        )
                      }
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-isbn13">ISBN-13</label>
                    <input
                      id="edit-isbn13"
                      type="text"
                      className="form-input form-input--mono"
                      value={draft.isbn13 ?? ''}
                      onChange={(e) => updateField('isbn13', e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-isbn10">ISBN-10</label>
                    <input
                      id="edit-isbn10"
                      type="text"
                      className="form-input form-input--mono"
                      value={draft.isbn10 ?? ''}
                      onChange={(e) => updateField('isbn10', e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-publisher">Publisher</label>
                    <input
                      id="edit-publisher"
                      type="text"
                      className="form-input"
                      value={draft.publisher ?? ''}
                      onChange={(e) => updateField('publisher', e.target.value)}
                    />
                  </div>
                  </>}

                  <div className="form-field">
                    <label htmlFor="edit-published-date">{isMusic ? 'Release Date' : 'Published Date'}</label>
                    <input
                      id="edit-published-date"
                      type="text"
                      className="form-input"
                      value={draft.publishedDate ?? ''}
                      onChange={(e) =>
                        updateField('publishedDate', e.target.value)
                      }
                      placeholder="YYYY or YYYY-MM-DD"
                    />
                  </div>

                  {!isMusic && <>
                  <div className="form-field">
                    <label htmlFor="edit-edition">Edition</label>
                    <input
                      id="edit-edition"
                      type="text"
                      className="form-input"
                      value={draft.edition ?? ''}
                      onChange={(e) => updateField('edition', e.target.value)}
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-language">Language</label>
                    <input
                      id="edit-language"
                      type="text"
                      className="form-input"
                      value={draft.language ?? ''}
                      onChange={(e) => updateField('language', e.target.value)}
                      placeholder="en"
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-page-count">Page Count</label>
                    <input
                      id="edit-page-count"
                      type="number"
                      min={1}
                      className="form-input"
                      value={draft.pageCount ?? ''}
                      onChange={(e) =>
                        updateField(
                          'pageCount',
                          sanitizeOptionalNumber(e.target.value, true),
                        )
                      }
                    />
                  </div>
                  </>}

                  <div className="form-field">
                    <label htmlFor="edit-barcode">Barcode</label>
                    <input
                      id="edit-barcode"
                      type="text"
                      inputMode={isMusic ? 'numeric' : undefined}
                      className="form-input form-input--mono"
                      value={draft.barcodeText ?? ''}
                      onChange={(e) =>
                        updateField('barcodeText', e.target.value)
                      }
                    />
                  </div>

                  {isMusic ? (
                    <div className="form-field form-field--full">
                      <button
                        type="button"
                        className="btn-action btn-secondary"
                        onClick={() => void handleMusicLookup()}
                        disabled={lookingUpMusic || saving || !draft.barcodeText?.trim()}
                      >
                        {lookingUpMusic ? 'Looking up…' : 'Look Up on MusicBrainz'}
                      </button>
                      <span className="field-hint">Only the barcode is sent to MusicBrainz.</span>
                      {draft.identifiers.musicbrainz && (
                        <a
                          href={`https://musicbrainz.org/release/${encodeURIComponent(draft.identifiers.musicbrainz)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          View MusicBrainz release
                        </a>
                      )}
                    </div>
                  ) : (
                  <div className="form-field form-field--full">
                    <label htmlFor="edit-description">Blurb / Description</label>
                    <textarea
                      id="edit-description"
                      rows={5}
                      className="form-textarea"
                      value={draft.description ?? ''}
                      onChange={(e) =>
                        updateField('description', e.target.value)
                      }
                    />
                  </div>
                  )}
                </div>
              )}

              {activeTab === 'classification' && (
                <div className="form-grid">
                  <div className="form-field form-field--full">
                    <label htmlFor="edit-genres">
                      Genres <span className="field-hint">(comma-separated)</span>
                    </label>
                    <input
                      id="edit-genres"
                      type="text"
                      className="form-input"
                      value={genresText}
                      onChange={(e) => setGenresText(e.target.value)}
                      placeholder={isMusic ? 'Jazz, Rock' : 'Science Fiction, Classics'}
                    />
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-tags-input">Tags</label>
                    <div className="tags-chip-list">
                      <Tag size={14} className="field-icon" aria-hidden="true" />
                      {draft.tags.map((tag) => (
                        <span key={tag} className="tag-chip">
                          {tag}
                          <button
                            type="button"
                            className="tag-chip-remove"
                            aria-label={`Remove tag ${tag}`}
                            onClick={() => removeTag(tag)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                      <input
                        id="edit-tags-input"
                        type="text"
                        className="tag-inline-input"
                        placeholder="Add tag, press Enter"
                        value={tagDraft}
                        onChange={(e) => setTagDraft(e.target.value)}
                        onKeyDown={handleTagKeyDown}
                      />
                      {tagDraft.trim() && (
                        <button
                          type="button"
                          className="btn-inline-add"
                          onClick={() => addTag(tagDraft)}
                        >
                          <Plus size={12} aria-hidden="true" />
                          Add
                        </button>
                      )}
                    </div>
                  </div>

                  {!isMusic && <>
                  <div className="form-field">
                    <label htmlFor="edit-rating-ext">External Rating</label>
                    <input
                      id="edit-rating-ext"
                      type="number"
                      step="0.01"
                      min={0}
                      max={5}
                      className="form-input"
                      value={draft.ratingExternal ?? ''}
                      onChange={(e) =>
                        updateField(
                          'ratingExternal',
                          sanitizeOptionalNumber(e.target.value),
                        )
                      }
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-rating-count">Rating Count</label>
                    <input
                      id="edit-rating-count"
                      type="number"
                      min={0}
                      className="form-input"
                      value={draft.ratingCount ?? ''}
                      onChange={(e) =>
                        updateField(
                          'ratingCount',
                          sanitizeOptionalNumber(e.target.value, true),
                        )
                      }
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-rating-source">Rating Source</label>
                    <select
                      id="edit-rating-source"
                      className="form-select"
                      value={draft.ratingSource ?? ''}
                      onChange={(e) =>
                        updateField(
                          'ratingSource',
                          (e.target.value || undefined) as
                            | RatingSource
                            | undefined,
                        )
                      }
                    >
                      <option value="">None</option>
                      {RATING_SOURCES.map((src) => (
                        <option key={src.value} value={src.value}>
                          {src.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-enrichment-status">Enrichment Status</label>
                    <select
                      id="edit-enrichment-status"
                      className="form-select"
                      value={draft.enrichmentStatus}
                      onChange={(e) =>
                        updateField(
                          'enrichmentStatus',
                          e.target.value as EnrichmentStatus,
                        )
                      }
                    >
                      <option value="pending">Pending</option>
                      <option value="enriched">Enriched</option>
                      <option value="partial">Partial</option>
                      <option value="not_found">Not Found</option>
                      <option value="manual">Manual</option>
                    </select>
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-external-url">External Link</label>
                    <div className="input-with-link">
                      <input
                        id="edit-external-url"
                        type="url"
                        className="form-input"
                        value={draft.externalUrl ?? ''}
                        onChange={(e) =>
                          updateField('externalUrl', e.target.value)
                        }
                        placeholder="https://openlibrary.org/..."
                      />
                      {draft.externalUrl && (
                        <a
                          href={draft.externalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="external-link-btn"
                          aria-label="Open external link"
                        >
                          <ExternalLink size={16} aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-identifiers">
                      Identifiers <span className="field-hint">(one per line: key: value)</span>
                    </label>
                    <textarea
                      id="edit-identifiers"
                      rows={3}
                      className="form-textarea form-input--mono"
                      value={identifiersText}
                      onChange={(e) => setIdentifiersText(e.target.value)}
                      placeholder={'openlibrary: OL12345M\ngoogle: abc123'}
                    />
                  </div>
                  </>}
                </div>
              )}

              {activeTab === 'physical' && (
                <div className="form-grid">
                  <div className="form-field">
                    <label htmlFor="edit-location">Location / Shelf</label>
                    <input
                      id="edit-location"
                      type="text"
                      className="form-input"
                      value={draft.location ?? ''}
                      onChange={(e) => updateField('location', e.target.value)}
                      placeholder="e.g. Living Room - Shelf 2"
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-copy-count">Copy Count</label>
                    <input
                      id="edit-copy-count"
                      type="number"
                      min={1}
                      className="form-input"
                      value={draft.copyCount}
                      onChange={(e) =>
                        updateField(
                          'copyCount',
                          Math.max(1, Number(e.target.value) || 1),
                        )
                      }
                    />
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-format">Format</label>
                    <select
                      id="edit-format"
                      className="form-select"
                      value={(isMusic ? draft.musicFormat : draft.format) ?? ''}
                      onChange={(e) => isMusic
                        ? updateField('musicFormat', (e.target.value || undefined) as MusicFormat | undefined)
                        : updateField('format', (e.target.value || undefined) as BookFormat | undefined)}
                    >
                      <option value="">Unspecified</option>
                      {(isMusic ? MUSIC_FORMATS : BOOK_FORMATS).map((fmt) => (
                        <option key={fmt} value={fmt}>
                          {fmt}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="form-field">
                    <label htmlFor="edit-condition">Condition</label>
                    <select
                      id="edit-condition"
                      className="form-select"
                      value={draft.condition ?? ''}
                      onChange={(e) =>
                        updateField(
                          'condition',
                          (e.target.value || undefined) as
                            | BookCondition
                            | undefined,
                        )
                      }
                    >
                      <option value="">Unspecified</option>
                      {BOOK_CONDITIONS.map((cond) => (
                        <option key={cond} value={cond}>
                          {cond}
                        </option>
                      ))}
                    </select>
                  </div>

                  {!isMusic && (
                  <div className="form-field">
                    <label htmlFor="edit-read-status">Read Status</label>
                    <select
                      id="edit-read-status"
                      className="form-select"
                      value={draft.readStatus}
                      onChange={(e) =>
                        updateField('readStatus', e.target.value as ReadStatus)
                      }
                    >
                      {READ_STATUSES.map((status) => (
                        <option key={status} value={status}>
                          {status}
                        </option>
                      ))}
                    </select>
                  </div>
                  )}

                  <div className="form-field">
                    <label htmlFor="edit-personal-rating">Personal Rating (1-5)</label>
                    <select
                      id="edit-personal-rating"
                      className="form-select"
                      value={draft.personalRating ?? ''}
                      onChange={(e) =>
                        updateField(
                          'personalRating',
                          sanitizeOptionalNumber(e.target.value),
                        )
                      }
                    >
                      <option value="">Unrated</option>
                      <option value="5">5 — Masterpiece</option>
                      <option value="4">4 — Very Good</option>
                      <option value="3">3 — Good</option>
                      <option value="2">2 — Fair</option>
                      <option value="1">1 — Poor</option>
                    </select>
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-lent-to">Lent To</label>
                    <input
                      id="edit-lent-to"
                      type="text"
                      className="form-input"
                      value={draft.lentTo ?? ''}
                      onChange={(e) => updateField('lentTo', e.target.value)}
                      placeholder="Name of borrower, if lent out"
                    />
                  </div>

                  <div className="form-field form-field--full">
                    <label htmlFor="edit-notes">Personal Notes</label>
                    <textarea
                      id="edit-notes"
                      rows={4}
                      className="form-textarea"
                      value={draft.notes ?? ''}
                      onChange={(e) => updateField('notes', e.target.value)}
                    />
                  </div>
                </div>
              )}

              {activeTab === 'media' && (!isNew || isMusic) && (
                <div className="drawer-media-section">
                  {!isMusic && (
                  <div className="drawer-media-actions">
                    <button
                      type="button"
                      className="btn-action btn-secondary"
                      onClick={handleRerunEnrichment}
                      disabled={enriching || saving}
                    >
                      {enriching ? (
                        <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                      ) : (
                        <RefreshCw size={16} aria-hidden="true" />
                      )}
                      <span>
                        {enriching ? 'Enriching…' : 'Re-run Enrichment'}
                      </span>
                    </button>
                  </div>
                  )}

                  <div className="drawer-media-grid">
                    <MediaPreviewCard
                      slot="cover"
                      blob={media?.coverImage ?? media?.coverThumb}
                      onSelect={setMediaSheetSlot}
                    />
                    {!isMusic && <>
                    <MediaPreviewCard
                      slot="barcode"
                      blob={media?.barcodeImage ?? media?.barcodeThumb}
                      onSelect={setMediaSheetSlot}
                    />
                    <MediaPreviewCard
                      slot="blurb"
                      blob={media?.blurbImage}
                      onSelect={setMediaSheetSlot}
                    />
                    <MediaPreviewCard
                      slot="infoPage"
                      blob={media?.infoPageImage}
                      onSelect={setMediaSheetSlot}
                    />
                    </>}
                  </div>

                  {!isMusic && (
                  <div className="form-field form-field--full">
                    <label htmlFor="edit-ocr-raw">Raw OCR Text</label>
                    <textarea
                      id="edit-ocr-raw"
                      rows={6}
                      className="form-textarea form-input--mono"
                      value={draft.ocrRawText ?? ''}
                      onChange={(e) =>
                        updateField('ocrRawText', e.target.value)
                      }
                      placeholder="No raw OCR text captured for this item."
                    />
                  </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <footer className="drawer-footer">
          {!isMusic && !isNew && activeTab !== 'media' && (
            <button
              type="button"
              className="btn-action btn-secondary"
              onClick={handleRerunEnrichment}
              disabled={enriching || saving || loading}
            >
              {enriching ? (
                <Loader2 size={16} className="spin-icon" aria-hidden="true" />
              ) : (
                <Sparkles size={16} aria-hidden="true" />
              )}
              <span>Re-enrich</span>
            </button>
          )}
          <div className="drawer-footer-spacer" />
          <button
            type="button"
            className="btn-action btn-secondary"
            onClick={onClose}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn-action btn-save-next"
            onClick={handleSave}
            disabled={saving || loading || (!isNew && originalBook?.id !== bookId)}
          >
            {saving ? (
              <Loader2 size={16} className="spin-icon" aria-hidden="true" />
            ) : isNew ? (
              <BookOpen size={16} aria-hidden="true" />
            ) : (
              <Save size={16} aria-hidden="true" />
            )}
            <span>{saving ? 'Saving…' : isNew ? (isMusic ? 'Add Audio' : 'Add Book') : 'Save Changes'}</span>
          </button>
        </footer>
      </aside>
    </div>

      <MediaRetakeSheet
        slot={mediaSheetSlot}
        previewBlob={getSlotPreviewBlob(mediaSheetSlot)}
        busy={mediaBusy}
        errorMessage={mediaError}
        onClose={() => {
          setMediaSheetSlot(null);
          setMediaError(null);
        }}
        onRetake={(slot) => {
          setMediaError(null);
          setMediaSheetSlot(null);
          setRetakeSlot(slot);
        }}
        onDelete={(slot) => void handleDeleteMedia(slot)}
      />

      {retakeSlot === 'cover' && isMusic ? (
        <MediaRetakeCamera
          slot="cover"
          onCancel={() => setRetakeSlot(null)}
          onSaved={() => {
            setRetakeSlot(null);
            setStatusMsg('Image updated. Save changes to keep it.');
          }}
          onCapture={(coverImage, coverThumb) => {
            setMedia((previous) => ({ ...previous, bookId: isNew ? '' : bookId, coverImage, coverThumb }));
            setCoverChanged(true);
          }}
        />
      ) : retakeSlot && !isMusic && bookId !== 'new' && (
        <MediaRetakeCamera
          bookId={bookId}
          slot={retakeSlot}
          onCancel={() => setRetakeSlot(null)}
          onSaved={() => void handleMediaSaved()}
        />
      )}
    </>
  );
}
