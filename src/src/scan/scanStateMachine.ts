import { cropBarcodeRegion, type ConfirmedBarcode } from '../barcode/barcodeClient';
import { isRetailBarcode } from '../barcode/barcodeFormats';
import {
  createBook,
  findDuplicatesByIsbnOrBarcode,
  updateBook,
  type NewBookInput,
} from '../db/bookRepository';
import { db, type LibrarinDB } from '../db/catalogDb';
import {
  BarcodeFormat,
  type BookMedia,
  type BookRecord,
  type CatalogKind,
  type EnrichmentStatus,
} from '../types/book';
import {
  DEFAULT_SCAN_FLOW,
  normalizeScanFlow,
  type ScanStageConfig,
  type ScanStageId,
} from '../types/settings';
import { newId } from '../utils/id';
import { extractIsbnsFromText, normalizeIsbn } from '../utils/isbn';
import {
  isDebugLoggingEnabled,
  logDebug,
  uploadDebugImage,
} from '../utils/debugLogger';
import {
  applyScannyFilter,
  createThumbnailBlob,
  enhanceColorCover,
  prepareOcrImage,
} from '../vision/filters';
import type { ImageFilterMode } from '../workers/vision.worker';
import { MUSIC_SCAN_FLOW } from './scanSession';

export type ScanStep = 'barcode' | 'cover' | 'blurb' | 'info_page' | 'review';

export type CaptureMediaSlot = 'barcode' | 'cover' | 'blurb' | 'infoPage';

export interface CapturedStepImage {
  full: Blob;
  thumb: Blob;
  width: number;
  height: number;
  capturedAt: string;
}

export interface CapturedScanImages {
  barcode?: CapturedStepImage;
  cover?: CapturedStepImage;
  blurb?: CapturedStepImage;
  infoPage?: CapturedStepImage;
}

export interface DuplicateWarningState {
  matches: BookRecord[];
  acknowledged: boolean;
}

export interface SessionDefaults {
  location?: string;
  tags: string[];
}

export interface BarcodeDecodedContext {
  barcode: ConfirmedBarcode;
  draft: BookRecord;
  image?: CapturedStepImage;
}

export interface BarcodeEnrichmentResult {
  fields?: Partial<BookRecord>;
  enrichmentStatus?: EnrichmentStatus;
}

export interface OcrRequestContext {
  target: 'blurb' | 'info_page';
  image: Blob;
  draft: BookRecord;
}

export interface OcrResultPayload {
  fields?: Partial<BookRecord>;
  ocrRawText?: string;
}

export interface ScanHooks {
  onBarcodeDecoded?: (
    ctx: BarcodeDecodedContext,
  ) => void | Promise<void | BarcodeEnrichmentResult>;
  onOcrRequested?: (
    ctx: OcrRequestContext,
  ) => void | Promise<void | OcrResultPayload>;
}

export interface ScanImageProcessor {
  applyFilter?: (
    imageData: ImageData,
    mode: ImageFilterMode,
  ) => Promise<ImageData>;
  encodeImage?: (
    imageData: ImageData,
    maxDim: number,
    mimeType: 'image/jpeg' | 'image/png',
    quality?: number,
  ) => Promise<Blob>;
}

export interface ScanWorkflowState {
  mediaType: CatalogKind;
  step: ScanStep;
  stepHistory: ScanStep[];
  scanFlow: ScanStageConfig[];
  draft: BookRecord;
  images: CapturedScanImages;
  sessionDefaults: SessionDefaults;
  barcodeScanned: boolean;
  metadataResolved: boolean;
  duplicateWarning: DuplicateWarningState | null;
  enrichmentRunning: boolean;
  ocrRunning: boolean;
  booksSavedInSession: number;
  lastSavedBook: BookRecord | null;
}

export interface ScanStateMachineOptions {
  database?: LibrarinDB;
  sessionDefaults?: Partial<SessionDefaults>;
  scanFlow?: ScanStageConfig[];
  hooks?: ScanHooks;
  imageProcessor?: ScanImageProcessor;
  isOnline?: () => boolean;
  thumbnailMaxDim?: number;
  fullResMaxDim?: number;
}

export type ScanStateListener = (state: ScanWorkflowState) => void;

export interface ApplyEnrichmentOptions {
  /**
   * When true, only fills fields that are currently empty on the draft
   * (used for OCR so API-resolved metadata or previously filled fields are never overwritten).
   */
  onlyIfEmpty?: boolean;
}

const NON_USER_EDIT_KEYS = new Set([
  'id',
  'mediaType',
  'createdAt',
  'updatedAt',
  'userEditedFields',
]);

function isFieldPresent<K extends keyof BookRecord>(
  book: BookRecord,
  key: K,
): boolean {
  const val = book[key];
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function mergeBookFields(
  current: BookRecord,
  fields: Partial<BookRecord>,
  enrichmentStatus?: EnrichmentStatus,
  options: ApplyEnrichmentOptions = {},
): BookRecord {
  const edited = new Set(current.userEditedFields);
  const merged: BookRecord = { ...current };

  const assignField = <K extends keyof BookRecord>(
    key: K,
    value: BookRecord[K] | undefined,
  ) => {
    if (value === undefined || edited.has(key as string)) return;
    if (typeof value === 'string' && !value.trim()) return;
    if (Array.isArray(value) && value.length === 0) return;
    if (options.onlyIfEmpty && isFieldPresent(current, key)) return;
    merged[key] = value;
  };

  assignField('title', fields.title);
  assignField('subtitle', fields.subtitle);
  assignField('authors', fields.authors);
  assignField('series', fields.series);
  assignField('seriesIndex', fields.seriesIndex);
  assignField('publisher', fields.publisher);
  assignField('publishedDate', fields.publishedDate);
  assignField('edition', fields.edition);
  assignField('language', fields.language);
  assignField('pageCount', fields.pageCount);
  assignField('description', fields.description);
  assignField('genres', fields.genres);
  assignField('isbn13', fields.isbn13 ? normalizeIsbn(fields.isbn13) : undefined);
  assignField('isbn10', fields.isbn10 ? normalizeIsbn(fields.isbn10) : undefined);
  assignField('ratingExternal', fields.ratingExternal);
  assignField('ratingCount', fields.ratingCount);
  assignField('ratingSource', fields.ratingSource);
  assignField('externalUrl', fields.externalUrl);

  if (fields.identifiers && !edited.has('identifiers')) {
    merged.identifiers = options.onlyIfEmpty
      ? { ...fields.identifiers, ...current.identifiers }
      : { ...current.identifiers, ...fields.identifiers };
  }

  if (fields.ocrRawText && fields.ocrRawText.trim()) {
    merged.ocrRawText = current.ocrRawText
      ? `${current.ocrRawText}\n\n${fields.ocrRawText}`
      : fields.ocrRawText;
  }

  if (enrichmentStatus) {
    merged.enrichmentStatus = enrichmentStatus;
  }

  merged.updatedAt = new Date().toISOString();
  return merged;
}

function normalizeTags(tags?: readonly string[]): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(trimmed);
    }
  }
  return out;
}

export function createDraftBook(
  defaults: SessionDefaults,
  mediaType: CatalogKind = 'books',
): BookRecord {
  const now = new Date().toISOString();
  const cleanLocation = defaults.location?.trim() || undefined;
  return {
    id: newId(),
    mediaType,
    title: '',
    authors: [],
    genres: [],
    tags: [...defaults.tags],
    identifiers: {},
    location: cleanLocation,
    readStatus: 'Unread',
    copyCount: 1,
    enrichmentStatus: mediaType === 'music' ? 'manual' : 'pending',
    userEditedFields: [],
    createdAt: now,
    updatedAt: now,
  };
}

export function shouldEnterInfoPage(state: {
  barcodeScanned: boolean;
  metadataResolved: boolean;
  draft: BookRecord;
  isOnline: boolean;
  enrichmentRunning: boolean;
}): boolean {
  if (state.draft.enrichmentStatus === 'enriched') {
    return false;
  }

  const hasCoreMetadata =
    state.draft.title.trim().length > 0 && state.draft.authors.length > 0;

  if (!state.barcodeScanned) {
    return !hasCoreMetadata;
  }

  if (state.draft.enrichmentStatus === 'not_found') {
    return !hasCoreMetadata;
  }

  if (!state.isOnline && !hasCoreMetadata) {
    return true;
  }

  if (!state.enrichmentRunning && !state.metadataResolved && !hasCoreMetadata) {
    return true;
  }

  return false;
}

const STEP_META: Record<
  ScanStageId,
  { action: string; shortLabel: string }
> = {
  barcode: { action: 'Show Barcode', shortLabel: 'Barcode' },
  cover: { action: 'Capture Front Cover', shortLabel: 'Cover' },
  blurb: { action: 'Capture Back Cover / Blurb', shortLabel: 'Back' },
  info_page: { action: 'Capture Copyright / Info Page', shortLabel: 'Copyright' },
};

export function getActiveFlowSteps(
  scanFlow: readonly ScanStageConfig[],
  includesInfoPage: boolean,
): ScanStageId[] {
  return scanFlow
    .filter((stage) => {
      if (!stage.enabled) return false;
      if (stage.id === 'info_page') return includesInfoPage;
      return true;
    })
    .map((stage) => stage.id);
}

export function getStepProgressInfo(
  step: ScanStep,
  includesInfoPage: boolean,
  scanFlow: readonly ScanStageConfig[] = DEFAULT_SCAN_FLOW,
  mediaType: CatalogKind = 'books',
): {
  stepNumber: number;
  totalSteps: number;
  banner: string;
  shortLabel: string;
  isOptional: boolean;
} {
  const effectiveIncludesInfoPage =
    (includesInfoPage &&
      scanFlow.some((s) => s.id === 'info_page' && s.enabled)) ||
    step === 'info_page';

  const activeSteps = getActiveFlowSteps(scanFlow, effectiveIncludesInfoPage);
  if (step !== 'review' && !activeSteps.includes(step)) {
    activeSteps.push(step);
  }

  const totalSteps = activeSteps.length;

  if (step === 'review') {
    return {
      stepNumber: totalSteps,
      totalSteps,
      banner: 'Quick Review & Save',
      shortLabel: 'Review',
      isOptional: false,
    };
  }

  const idx = activeSteps.indexOf(step);
  const stepNumber = idx >= 0 ? idx + 1 : totalSteps;
  const meta = mediaType === 'music' && step === 'cover'
    ? { action: 'Capture Front Artwork', shortLabel: 'Artwork' }
    : STEP_META[step];

  return {
    stepNumber,
    totalSteps,
    banner: `Step ${stepNumber} of ${totalSteps}: ${meta.action}`,
    shortLabel: meta.shortLabel,
    isOptional: !(mediaType === 'music' && step === 'cover'),
  };
}

export function isEditableElementFocused(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (
    typeof el.closest === 'function' &&
    el.closest('input, textarea, select, [contenteditable="true"]')
  ) {
    return true;
  }
  return false;
}

export class ScanStateMachine {
  private database: LibrarinDB;
  private hooks: ScanHooks;
  private imageProcessor: Required<ScanImageProcessor>;
  private isOnlineFn: () => boolean;
  private thumbnailMaxDim: number;
  private fullResMaxDim: number;
  private listeners = new Set<ScanStateListener>();
  private state: ScanWorkflowState;
  private activeOcrJobs = 0;
  private activeEnrichmentJobs = 0;
  private duplicatePrefilledFields = new Set<keyof BookRecord>();

  constructor(options: ScanStateMachineOptions = {}) {
    this.database = options.database ?? db;
    this.hooks = options.hooks ?? {};
    this.isOnlineFn =
      options.isOnline ??
      (() => (typeof navigator !== 'undefined' ? navigator.onLine : true));
    this.thumbnailMaxDim = options.thumbnailMaxDim ?? 240;
    this.fullResMaxDim = options.fullResMaxDim ?? 1920;

    this.imageProcessor = {
      applyFilter:
        options.imageProcessor?.applyFilter ??
        (async (img, mode) =>
          mode === 'ocr-soft'
            ? prepareOcrImage(img)
            : mode === 'scanny'
              ? applyScannyFilter(img)
              : enhanceColorCover(img)),
      encodeImage:
        options.imageProcessor?.encodeImage ??
        ((img, maxDim, mimeType, quality) =>
          createThumbnailBlob(img, maxDim, mimeType, quality)),
    };

    const sessionDefaults: SessionDefaults = {
      location: options.sessionDefaults?.location?.trim() || undefined,
      tags: normalizeTags(options.sessionDefaults?.tags),
    };

    const scanFlow = normalizeScanFlow(options.scanFlow);
    const initialStep = this.resolveInitialStep(scanFlow);

    this.state = {
      mediaType: 'books',
      step: initialStep,
      stepHistory: [],
      scanFlow,
      draft: createDraftBook(sessionDefaults),
      images: {},
      sessionDefaults,
      barcodeScanned: false,
      metadataResolved: false,
      duplicateWarning: null,
      enrichmentRunning: false,
      ocrRunning: false,
      booksSavedInSession: 0,
      lastSavedBook: null,
    };
  }

  private resolveInitialStep(scanFlow: readonly ScanStageConfig[]): ScanStep {
    const first = scanFlow.find((s) => s.enabled);
    return first ? first.id : 'review';
  }

  private isStepCaptured(step: ScanStageId): boolean {
    switch (step) {
      case 'barcode':
        return Boolean(this.state.images.barcode || this.state.barcodeScanned);
      case 'cover':
        return Boolean(this.state.images.cover);
      case 'blurb':
        return Boolean(this.state.images.blurb);
      case 'info_page':
        return Boolean(this.state.images.infoPage);
    }
  }

  private isStageEnabled(step: ScanStageId): boolean {
    return this.state.scanFlow.some((s) => s.id === step && s.enabled);
  }

  private getNextStepAfter(
    completedStep: ScanStageId,
    overrides?: { barcodeScanned?: boolean; draft?: BookRecord },
  ): ScanStep {
    const flow = this.state.scanFlow;
    const currentIndex = flow.findIndex((s) => s.id === completedStep);
    const startIndex = currentIndex >= 0 ? currentIndex + 1 : flow.length;

    const infoPageNeeded = this.state.mediaType === 'books' && shouldEnterInfoPage({
      barcodeScanned: overrides?.barcodeScanned ?? this.state.barcodeScanned,
      metadataResolved: this.state.metadataResolved,
      draft: overrides?.draft ?? this.state.draft,
      isOnline: this.isOnlineFn(),
      enrichmentRunning: this.state.enrichmentRunning,
    });

    for (let i = startIndex; i < flow.length; i += 1) {
      const stage = flow[i]!;
      if (!stage.enabled) continue;
      if (stage.id === 'info_page' && !infoPageNeeded) continue;
      if (this.isStepCaptured(stage.id)) continue;
      return stage.id;
    }

    return 'review';
  }

  setScanFlow(nextFlow: readonly ScanStageConfig[]): void {
    if (this.state.mediaType === 'music') return;
    const normalized = normalizeScanFlow(nextFlow);
    const currentStep = this.state.step;

    let nextStep: ScanStep = currentStep;
    const hasProgress =
      this.state.stepHistory.length > 0 ||
      this.state.barcodeScanned ||
      Object.keys(this.state.images).length > 0;

    if (!hasProgress) {
      nextStep = this.resolveInitialStep(normalized);
    } else if (
      currentStep !== 'review' &&
      !normalized.some((s) => s.id === currentStep && s.enabled)
    ) {
      // Current stage was disabled mid-book: advance to the next enabled, uncaptured stage or review
      const infoPageNeeded = shouldEnterInfoPage({
        barcodeScanned: this.state.barcodeScanned,
        metadataResolved: this.state.metadataResolved,
        draft: this.state.draft,
        isOnline: this.isOnlineFn(),
        enrichmentRunning: this.state.enrichmentRunning,
      });
      const fallback = normalized.find((stage) => {
        if (!stage.enabled) return false;
        if (stage.id === 'info_page' && !infoPageNeeded) return false;
        return !this.isStepCaptured(stage.id);
      });
      nextStep = fallback ? fallback.id : 'review';
    }

    this.updateState({
      scanFlow: normalized,
      step: nextStep,
    });
  }

  setSessionKind(mediaType: CatalogKind, bookFlow?: readonly ScanStageConfig[]): void {
    if (mediaType === this.state.mediaType) return;
    const scanFlow = mediaType === 'music'
      ? MUSIC_SCAN_FLOW.map((stage) => ({ ...stage }))
      : normalizeScanFlow(bookFlow);
    this.updateState({
      ...this.newDraftState(mediaType, scanFlow),
      mediaType,
      scanFlow,
      lastSavedBook: null,
    });
  }

  getState(): ScanWorkflowState {
    return this.state;
  }

  subscribe(listener: ScanStateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setHooks(hooks: ScanHooks): void {
    this.hooks = hooks;
  }

  setThumbnailMaxDim(maxDim: number): void {
    if (maxDim > 0) {
      this.thumbnailMaxDim = maxDim;
    }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private updateState(patch: Partial<ScanWorkflowState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.emit();
  }

  setSessionDefaults(nextDefaults: Partial<SessionDefaults>): void {
    const prevDefaults = this.state.sessionDefaults;
    const updatedDefaults: SessionDefaults = {
      location:
        nextDefaults.location !== undefined
          ? nextDefaults.location.trim() || undefined
          : prevDefaults.location,
      tags:
        nextDefaults.tags !== undefined
          ? normalizeTags(nextDefaults.tags)
          : prevDefaults.tags,
    };

    const draft = { ...this.state.draft };
    const edited = new Set(draft.userEditedFields);

    if (!edited.has('location')) {
      draft.location = updatedDefaults.location;
    }
    if (!edited.has('tags')) {
      const customTags = draft.tags.filter(
        (t) =>
          !prevDefaults.tags.some((pt) => pt.toLowerCase() === t.toLowerCase()),
      );
      draft.tags = normalizeTags([...updatedDefaults.tags, ...customTags]);
    }
    draft.updatedAt = new Date().toISOString();

    this.updateState({
      sessionDefaults: updatedDefaults,
      draft,
    });
  }

  updateDraft(
    changes: Partial<Omit<BookRecord, 'id' | 'createdAt'>>,
    options: { markUserEdited?: boolean } = { markUserEdited: true },
  ): void {
    const draft = { ...this.state.draft };
    const edited = new Set(draft.userEditedFields);

    if (options.markUserEdited !== false) {
      for (const key of Object.keys(changes)) {
        if (!NON_USER_EDIT_KEYS.has(key)) {
          edited.add(key);
        }
      }
    }

    const nextIsbn13 =
      changes.isbn13 !== undefined
        ? changes.isbn13.trim()
          ? normalizeIsbn(changes.isbn13)
          : undefined
        : draft.isbn13;

    const nextIsbn10 =
      changes.isbn10 !== undefined
        ? changes.isbn10.trim()
          ? normalizeIsbn(changes.isbn10)
          : undefined
        : draft.isbn10;

    for (const key of Object.keys(changes)) {
      this.duplicatePrefilledFields.delete(key as keyof BookRecord);
    }

    const updatedDraft: BookRecord = {
      ...draft,
      ...changes,
      mediaType: this.state.mediaType,
      isbn13: this.state.mediaType === 'books' ? nextIsbn13 : undefined,
      isbn10: this.state.mediaType === 'books' ? nextIsbn10 : undefined,
      userEditedFields: Array.from(edited),
      updatedAt: new Date().toISOString(),
    };

    const barcodeChanged =
      this.state.mediaType === 'music' &&
      (updatedDraft.barcodeText ?? '') !== (draft.barcodeText ?? '');
    const resolvedDraft = barcodeChanged
      ? this.clearDuplicatePrefilledFields(updatedDraft, true)
      : updatedDraft;

    const hasCore =
      resolvedDraft.title.trim().length > 0 && resolvedDraft.authors.length > 0;

    this.updateState({
      draft: resolvedDraft,
      metadataResolved: this.state.metadataResolved || hasCore,
      ...(barcodeChanged ? { duplicateWarning: null } : {}),
    });
  }

  applyExternalEnrichment(
    draftId: string,
    fields: Partial<BookRecord>,
    enrichmentStatus?: EnrichmentStatus,
    options: ApplyEnrichmentOptions = {},
  ): void {
    if (this.state.mediaType === 'music' || this.state.draft.id !== draftId) return;

    const merged = mergeBookFields(
      this.state.draft,
      fields,
      enrichmentStatus,
      options,
    );

    const resolved =
      enrichmentStatus === 'enriched' ||
      (merged.title.trim().length > 0 && merged.authors.length > 0);

    this.updateState({
      draft: merged,
      metadataResolved: this.state.metadataResolved || resolved,
    });
  }

  private async applyLateEnrichmentToSavedBook(
    bookId: string,
    fields: Partial<BookRecord>,
    enrichmentStatus?: EnrichmentStatus,
    options: ApplyEnrichmentOptions = {},
  ): Promise<BookRecord | undefined> {
    const existing = await this.database.books.get(bookId);
    if (!existing) return undefined;

    const merged = mergeBookFields(
      existing,
      fields,
      enrichmentStatus,
      options,
    );

    const { id: _id, createdAt: _createdAt, ...changes } = merged;
    const saved = await updateBook(
      bookId,
      changes,
      { markUserEdited: false },
      this.database,
    );

    if (saved && this.state.lastSavedBook?.id === bookId) {
      this.updateState({ lastSavedBook: saved });
    }
    return saved;
  }

  private async processImage(
    rawImageData: ImageData,
    mode: ImageFilterMode,
    mimeType: 'image/jpeg' | 'image/png',
    debugContext?: { step: string; draftId: string },
    thumbMimeType: 'image/jpeg' | 'image/png' = mimeType,
  ): Promise<CapturedStepImage> {
    const filtered = await this.imageProcessor.applyFilter(rawImageData, mode);
    const [full, thumb] = await Promise.all([
      this.imageProcessor.encodeImage(
        filtered,
        this.fullResMaxDim,
        mimeType,
        0.88,
      ),
      this.imageProcessor.encodeImage(
        filtered,
        this.thumbnailMaxDim,
        thumbMimeType,
        0.8,
      ),
    ]);

    if (debugContext && isDebugLoggingEnabled()) {
      uploadDebugImage(full, {
        step: debugContext.step,
        variant: 'processed',
        draftId: debugContext.draftId,
      });
      // Also upload the raw pre-filter frame so filter/OCR quality can be compared side-by-side
      void this.imageProcessor
        .encodeImage(rawImageData, this.fullResMaxDim, 'image/jpeg', 0.85)
        .then((rawBlob) => {
          uploadDebugImage(rawBlob, {
            step: debugContext.step,
            variant: 'raw',
            draftId: debugContext.draftId,
          });
        })
        .catch(() => undefined);
    }

    return {
      full,
      thumb,
      width: filtered.width,
      height: filtered.height,
      capturedAt: new Date().toISOString(),
    };
  }

  async handleBarcodeDecoded(
    confirmed: ConfirmedBarcode,
    frameImageData?: ImageData,
  ): Promise<BookRecord[]> {
    const { draft: { id: activeDraftId }, mediaType } = this.state;
    const isMusic = mediaType === 'music';
    const { barcodeText, barcodeFormat } = confirmed;
    const isCurrent = () =>
      this.state.draft.id === activeDraftId &&
      (!isMusic || this.state.step === 'barcode');
    if (isMusic && (!isCurrent() || !isRetailBarcode(barcodeText, barcodeFormat))) {
      return [];
    }
    const isbn13 = isMusic ? undefined : confirmed.isbn13;
    const isbn10 = isMusic ? undefined : confirmed.isbn10;

    let capturedBarcode: CapturedStepImage | undefined;
    if (frameImageData && frameImageData.width > 0 && frameImageData.height > 0) {
      const cropped = cropBarcodeRegion(frameImageData, confirmed.position, 16);
      capturedBarcode = await this.processImage(cropped, 'scanny', 'image/png', {
        step: 'barcode',
        draftId: activeDraftId,
      });
    }

    if (!isCurrent()) {
      return [];
    }

    const duplicates = await findDuplicatesByIsbnOrBarcode(
      {
        isbn13,
        isbn10,
        barcodeText,
      },
      this.database,
      mediaType,
    );

    if (!isCurrent()) {
      return duplicates;
    }

    const edited = new Set(this.state.draft.userEditedFields);
    const baseDraft = this.clearDuplicatePrefilledFields(this.state.draft, isMusic);
    const nextDraft: BookRecord = {
      ...baseDraft,
      barcodeText,
      barcodeFormat,
      isbn13: edited.has('isbn13')
        ? baseDraft.isbn13
        : (isbn13 ?? baseDraft.isbn13),
      isbn10: edited.has('isbn10')
        ? baseDraft.isbn10
        : (isbn10 ?? baseDraft.isbn10),
      updatedAt: new Date().toISOString(),
    };

    if (duplicates.length > 0) {
      const primary = duplicates[0]!;
      if (!edited.has('title') && !nextDraft.title && primary.title) {
        nextDraft.title = primary.title;
        this.duplicatePrefilledFields.add('title');
      }
      if (isMusic) {
        if (!edited.has('artistCredit') && !nextDraft.artistCredit && primary.artistCredit) {
          nextDraft.artistCredit = primary.artistCredit;
          this.duplicatePrefilledFields.add('artistCredit');
        }
        if (!edited.has('musicFormat') && !nextDraft.musicFormat && primary.musicFormat) {
          nextDraft.musicFormat = primary.musicFormat;
          this.duplicatePrefilledFields.add('musicFormat');
        }
      } else {
        if (!edited.has('authors') && !nextDraft.authors.length && primary.authors.length) {
          nextDraft.authors = [...primary.authors];
          this.duplicatePrefilledFields.add('authors');
        }
        if (!edited.has('publisher') && !nextDraft.publisher && primary.publisher) {
          nextDraft.publisher = primary.publisher;
          this.duplicatePrefilledFields.add('publisher');
        }
      }
      if (
        !edited.has('publishedDate') &&
        !nextDraft.publishedDate &&
        primary.publishedDate
      ) {
        nextDraft.publishedDate = primary.publishedDate;
        this.duplicatePrefilledFields.add('publishedDate');
      }
    }

    const nextHistory =
      this.state.step === 'barcode'
        ? [...this.state.stepHistory, 'barcode' as ScanStep]
        : this.state.stepHistory;

    const nextStep: ScanStep =
      this.state.step === 'barcode'
        ? this.getNextStepAfter('barcode', {
            barcodeScanned: true,
            draft: nextDraft,
          })
        : this.state.step;

    this.updateState({
      step: nextStep,
      stepHistory: nextHistory,
      draft: nextDraft,
      images: capturedBarcode
        ? { ...this.state.images, barcode: capturedBarcode }
        : this.state.images,
      barcodeScanned: true,
      duplicateWarning:
        duplicates.length > 0
          ? { matches: duplicates, acknowledged: false }
          : null,
    });

    if (!isMusic && this.hooks.onBarcodeDecoded) {
      this.triggerBarcodeHook(activeDraftId, confirmed, capturedBarcode);
    }

    return duplicates;
  }

  private triggerBarcodeHook(
    draftId: string,
    barcode: ConfirmedBarcode,
    image?: CapturedStepImage,
    draftSnapshot?: BookRecord,
  ): void {
    const hook = this.hooks.onBarcodeDecoded;
    if (!hook) return;

    this.activeEnrichmentJobs += 1;
    if (this.state.mediaType === 'books') this.updateState({ enrichmentRunning: true });

    const targetDraft =
      draftSnapshot ??
      (this.state.draft.id === draftId ? this.state.draft : undefined);
    if (!targetDraft) {
      this.activeEnrichmentJobs = Math.max(0, this.activeEnrichmentJobs - 1);
      this.updateState({ enrichmentRunning: this.state.mediaType === 'books' && this.activeEnrichmentJobs > 0 });
      return;
    }

    void Promise.resolve(
      hook({
        barcode,
        draft: targetDraft,
        image,
      }),
    )
      .then(async (result) => {
        if (!result || (!result.fields && !result.enrichmentStatus)) return;
        if (this.state.draft.id === draftId) {
          this.applyExternalEnrichment(
            draftId,
            result.fields ?? {},
            result.enrichmentStatus,
          );
        } else {
          await this.applyLateEnrichmentToSavedBook(
            draftId,
            result.fields ?? {},
            result.enrichmentStatus,
          );
        }
      })
      .catch((err) => {
        logDebug('error', 'enrichment', 'Barcode enrichment hook failed', {
          draftId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.activeEnrichmentJobs = Math.max(0, this.activeEnrichmentJobs - 1);
        this.updateState({ enrichmentRunning: this.state.mediaType === 'books' && this.activeEnrichmentJobs > 0 });
      });
  }

  private triggerOcrHook(
    draftId: string,
    target: 'blurb' | 'info_page',
    image: Blob,
  ): void {
    const hook = this.hooks.onOcrRequested;
    if (!hook) return;

    const hadIsbnBefore =
      this.state.draft.id === draftId &&
      Boolean(this.state.draft.isbn13 || this.state.draft.isbn10);

    this.activeOcrJobs += 1;
    this.updateState({ ocrRunning: true });

    void Promise.resolve(
      hook({
        target,
        image,
        draft: this.state.draft,
      }),
    )
      .then(async (result) => {
        if (!result) return;
        const fields: Partial<BookRecord> = { ...(result.fields ?? {}) };
        if (result.ocrRawText) {
          fields.ocrRawText = result.ocrRawText;
          if (!fields.isbn13 && !fields.isbn10 && target === 'info_page') {
            const extracted = extractIsbnsFromText(result.ocrRawText);
            if (extracted.isbn13) fields.isbn13 = extracted.isbn13;
            if (extracted.isbn10) fields.isbn10 = extracted.isbn10;
          }
        }

        if (this.state.draft.id === draftId) {
          this.applyExternalEnrichment(draftId, fields, undefined, {
            onlyIfEmpty: true,
          });

          const currentDraft = this.state.draft;
          const discoveredIsbn13 = currentDraft.isbn13;
          const discoveredIsbn10 = currentDraft.isbn10;

          if (target === 'info_page' && (discoveredIsbn13 || discoveredIsbn10)) {
            if (!this.state.duplicateWarning) {
              const dupes = await findDuplicatesByIsbnOrBarcode(
                {
                  isbn13: discoveredIsbn13,
                  isbn10: discoveredIsbn10,
                },
                this.database,
                'books',
              );
              if (this.state.draft.id === draftId && dupes.length > 0) {
                this.updateState({
                  duplicateWarning: { matches: dupes, acknowledged: false },
                });
              }
            }

            // Trigger online metadata lookup when a valid ISBN is newly discovered via OCR
            if (
              !hadIsbnBefore &&
              this.isOnlineFn() &&
              this.hooks.onBarcodeDecoded &&
              this.state.draft.id === draftId
            ) {
              const syntheticBarcode: ConfirmedBarcode = {
                barcodeText: discoveredIsbn13 ?? discoveredIsbn10!,
                barcodeFormat: BarcodeFormat.EAN_13,
                isbn13: discoveredIsbn13,
                isbn10: discoveredIsbn10,
                position: {
                  topLeft: { x: 0, y: 0 },
                  topRight: { x: 0, y: 0 },
                  bottomLeft: { x: 0, y: 0 },
                  bottomRight: { x: 0, y: 0 },
                },
              };
              this.triggerBarcodeHook(
                draftId,
                syntheticBarcode,
                undefined,
                this.state.draft,
              );
            }
          }
        } else {
          // Book was already saved & advanced while OCR ran in background; persist missing fields to IndexedDB
          const savedBook = await this.applyLateEnrichmentToSavedBook(
            draftId,
            fields,
            undefined,
            { onlyIfEmpty: true },
          );

          if (
            savedBook &&
            target === 'info_page' &&
            !hadIsbnBefore &&
            (savedBook.isbn13 || savedBook.isbn10) &&
            this.isOnlineFn() &&
            this.hooks.onBarcodeDecoded
          ) {
            const syntheticBarcode: ConfirmedBarcode = {
              barcodeText: savedBook.isbn13 ?? savedBook.isbn10!,
              barcodeFormat: BarcodeFormat.EAN_13,
              isbn13: savedBook.isbn13,
              isbn10: savedBook.isbn10,
              position: {
                topLeft: { x: 0, y: 0 },
                topRight: { x: 0, y: 0 },
                bottomLeft: { x: 0, y: 0 },
                bottomRight: { x: 0, y: 0 },
              },
            };
            this.triggerBarcodeHook(
              draftId,
              syntheticBarcode,
              undefined,
              savedBook,
            );
          }
        }
      })
      .catch((err) => {
        logDebug('error', 'ocr', `OCR hook failed for ${target}`, {
          draftId,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        this.activeOcrJobs = Math.max(0, this.activeOcrJobs - 1);
        this.updateState({ ocrRunning: this.state.mediaType === 'books' && this.activeOcrJobs > 0 });
      });
  }

  async captureStepFrame(
    imageData: ImageData,
    forStep: ScanStep = this.state.step,
  ): Promise<CapturedStepImage | null> {
    if (forStep === 'review') return null;
    const isMusic = this.state.mediaType === 'music';
    if (isMusic && (forStep !== this.state.step || !this.isStageEnabled(forStep))) return null;

    const draftId = this.state.draft.id;

    if (forStep === 'barcode') {
      const captured = await this.processImage(imageData, 'scanny', 'image/png', {
        step: 'barcode',
        draftId,
      });
      if (this.state.draft.id !== draftId || (isMusic && this.state.step !== forStep)) return null;

      this.updateState({
        step: this.getNextStepAfter('barcode'),
        stepHistory: [...this.state.stepHistory, 'barcode'],
        images: { ...this.state.images, barcode: captured },
      });
      return captured;
    }

    if (forStep === 'cover') {
      const captured = await this.processImage(
        imageData,
        'color-cover',
        'image/jpeg',
        { step: 'cover', draftId },
      );
      if (this.state.draft.id !== draftId || (isMusic && this.state.step !== forStep)) return null;

      this.updateState({
        step: this.getNextStepAfter('cover'),
        stepHistory: [...this.state.stepHistory, 'cover'],
        images: { ...this.state.images, cover: captured },
      });
      return captured;
    }

    if (forStep === 'blurb') {
      const captured = await this.processImage(
        imageData,
        'ocr-soft',
        'image/png',
        { step: 'blurb', draftId },
        'image/jpeg',
      );
      if (this.state.draft.id !== draftId) return null;

      const nextStep: ScanStep = this.getNextStepAfter('blurb');
      this.updateState({
        step: nextStep,
        stepHistory: [...this.state.stepHistory, 'blurb'],
        images: { ...this.state.images, blurb: captured },
      });

      if (this.hooks.onOcrRequested) {
        this.triggerOcrHook(draftId, 'blurb', captured.full);
      }
      return captured;
    }

    if (forStep === 'info_page') {
      const captured = await this.processImage(
        imageData,
        'ocr-soft',
        'image/png',
        { step: 'info_page', draftId },
        'image/jpeg',
      );
      if (this.state.draft.id !== draftId) return null;

      this.updateState({
        step: this.getNextStepAfter('info_page'),
        stepHistory: [...this.state.stepHistory, 'info_page'],
        images: { ...this.state.images, infoPage: captured },
      });

      if (this.hooks.onOcrRequested) {
        this.triggerOcrHook(draftId, 'info_page', captured.full);
      }
      return captured;
    }

    return null;
  }

  needsInfoPage(): boolean {
    if (!this.isStageEnabled('info_page')) {
      return false;
    }
    return shouldEnterInfoPage({
      barcodeScanned: this.state.barcodeScanned,
      metadataResolved: this.state.metadataResolved,
      draft: this.state.draft,
      isOnline: this.isOnlineFn(),
      enrichmentRunning: this.state.enrichmentRunning,
    });
  }

  skipStep(): void {
    const current = this.state.step;
    if (current === 'review') return;
    if (this.state.mediaType === 'music' && current === 'cover') return;

    const nextStep = this.getNextStepAfter(current);
    logDebug('info', 'scan', `Step skipped: ${current}`, {
      skipped: current,
      nextStep,
      draftId: this.state.draft.id,
    });

    this.updateState({
      step: nextStep,
      stepHistory: [...this.state.stepHistory, current],
    });
  }

  retakeStep(targetStep?: Exclude<ScanStep, 'review'>): void {
    if (targetStep) {
      logDebug('info', 'scan', `Step retaken: ${targetStep}`, {
        targetStep,
        fromStep: this.state.step,
        draftId: this.state.draft.id,
      });
      this.clearStepCapture(targetStep);
      return;
    }

    if (this.state.step !== 'review') {
      // If currently on a camera step, retake the most recently completed step if no image captured yet on this step,
      // or stay on current step if user wants to recapture it.
      const prevStep =
        this.state.stepHistory[this.state.stepHistory.length - 1];
      if (prevStep && prevStep !== 'review') {
        logDebug('info', 'scan', `Step retaken: ${prevStep}`, {
          targetStep: prevStep,
          fromStep: this.state.step,
          draftId: this.state.draft.id,
        });
        const nextHistory = this.state.stepHistory.slice(0, -1);
        this.clearStepCapture(prevStep, nextHistory);
      }
      return;
    }

    const lastStep = this.state.stepHistory[this.state.stepHistory.length - 1];
    const stepToRetake: Exclude<ScanStep, 'review'> =
      lastStep && lastStep !== 'review' ? lastStep : 'cover';
    logDebug('info', 'scan', `Step retaken: ${stepToRetake}`, {
      targetStep: stepToRetake,
      fromStep: this.state.step,
      draftId: this.state.draft.id,
    });
    const nextHistory =
      lastStep && lastStep !== 'review'
        ? this.state.stepHistory.slice(0, -1)
        : this.state.stepHistory;
    this.clearStepCapture(stepToRetake, nextHistory);
  }

  private clearStepCapture(
    step: Exclude<ScanStep, 'review'>,
    historyOverride?: ScanStep[],
  ): void {
    if (this.state.mediaType === 'music' && !this.isStageEnabled(step)) return;
    const images: CapturedScanImages = { ...this.state.images };
    if (step === 'barcode') delete images.barcode;
    if (step === 'cover') delete images.cover;
    if (step === 'blurb') delete images.blurb;
    if (step === 'info_page') delete images.infoPage;

    const history =
      historyOverride ??
      this.state.stepHistory.slice(
        0,
        Math.max(0, this.state.stepHistory.lastIndexOf(step)),
      );

    const nextDraftState =
      step === 'barcode'
        ? this.clearDuplicatePrefilledFields(
            this.state.mediaType === 'music'
              ? { ...this.state.draft, barcodeText: undefined, barcodeFormat: undefined }
              : this.state.draft,
            this.state.mediaType === 'music',
          )
        : undefined;

    this.updateState({
      step,
      stepHistory: history,
      images,
      ...(nextDraftState ? { draft: nextDraftState } : {}),
      barcodeScanned: step === 'barcode' ? false : this.state.barcodeScanned,
      duplicateWarning:
        step === 'barcode' ? null : this.state.duplicateWarning,
    });
  }

  goToInfoPage(): void {
    if (this.state.mediaType === 'music') return;
    const nextHistory =
      this.state.step !== 'info_page'
        ? [...this.state.stepHistory, this.state.step]
        : this.state.stepHistory;
    this.updateState({
      step: 'info_page',
      stepHistory: nextHistory,
    });
  }

  goToStep(step: ScanStep): void {
    if (step === this.state.step) return;
    if (this.state.mediaType === 'music' && step !== 'review' && !this.isStageEnabled(step)) return;
    this.updateState({
      step,
      stepHistory: [...this.state.stepHistory, this.state.step],
    });
  }

  acknowledgeDuplicateAddCopy(): void {
    if (!this.state.duplicateWarning) return;
    const totalExistingCopies = this.state.duplicateWarning.matches.reduce(
      (sum, b) => sum + (b.copyCount || 1),
      0,
    );

    const nextCopyCount = Math.max(this.state.draft.copyCount, totalExistingCopies + 1);
    if (
      !this.state.draft.userEditedFields.includes('copyCount') &&
      nextCopyCount !== this.state.draft.copyCount
    ) {
      this.duplicatePrefilledFields.add('copyCount');
    }

    const nextDraft: BookRecord = {
      ...this.state.draft,
      copyCount: nextCopyCount,
      updatedAt: new Date().toISOString(),
    };

    this.updateState({
      draft: nextDraft,
      duplicateWarning: {
        ...this.state.duplicateWarning,
        acknowledged: true,
      },
    });
  }

  cancelCurrentBook(): void {
    this.resetForNextBook();
  }

  async canSaveMusicReview(): Promise<boolean> {
    const { draft, step, duplicateWarning, mediaType, images } = this.state;
    if (mediaType !== 'music' || step !== 'review') return false;
    if (!images.cover) return false;
    if (duplicateWarning) return duplicateWarning.acknowledged;
    const barcodeText = draft.barcodeText?.trim();
    if (!barcodeText) return true;

    const matches = await findDuplicatesByIsbnOrBarcode(
      { barcodeText },
      this.database,
      mediaType,
    );
    if (
      this.state.step !== 'review' ||
      this.state.draft.id !== draft.id ||
      this.state.draft.barcodeText !== draft.barcodeText
    ) return false;
    if (!matches.length) return true;
    this.updateState({ duplicateWarning: { matches, acknowledged: false } });
    return false;
  }

  async saveAndAdvance(): Promise<BookRecord> {
    const { draft, images, mediaType } = this.state;
    if (mediaType === 'music' && !images.cover) {
      throw new Error('Front artwork is required before saving an Audio release.');
    }
    const barcodeText = draft.barcodeText?.trim() || undefined;

    const fallbackTitle =
      draft.title.trim() ||
      (draft.isbn13
        ? `Untitled (${draft.isbn13})`
        : barcodeText
          ? `Untitled (${barcodeText})`
          : mediaType === 'music' ? 'Untitled Release' : 'Untitled Book');

    const input: NewBookInput = {
      ...draft,
      title: fallbackTitle,
      ...(mediaType === 'music' ? { barcodeText } : {}),
    };

    const media: Omit<BookMedia, 'bookId'> = {
      coverImage: images.cover?.full,
      coverThumb: images.cover?.thumb,
      barcodeImage: images.barcode?.full,
      barcodeThumb: images.barcode?.thumb,
      blurbImage: images.blurb?.full,
      infoPageImage: images.infoPage?.full,
    };

    const saved = await createBook(input, media, this.database);

    const nextCount = this.state.booksSavedInSession + 1;
    if (this.state.draft.id === draft.id) {
      this.resetForNextBook({ booksSavedInSession: nextCount, lastSavedBook: saved });
    } else {
      this.updateState({ booksSavedInSession: nextCount });
    }

    return saved;
  }

  resetForNextBook(
    preserve?: Pick<
      ScanWorkflowState,
      'booksSavedInSession' | 'lastSavedBook'
    >,
  ): void {
    this.updateState({
      ...this.newDraftState(this.state.mediaType, this.state.scanFlow),
      ...preserve,
    });
  }

  private clearDuplicatePrefilledFields(draft: BookRecord, isMusic: boolean): BookRecord {
    const edited = new Set(draft.userEditedFields);
    const nextDraft: BookRecord = { ...draft };
    for (const key of this.duplicatePrefilledFields) {
      if (edited.has(key as string)) continue;
      if (key === 'copyCount') {
        nextDraft.copyCount = 1;
      } else if (key === 'authors') {
        nextDraft.authors = [];
      } else if (key === 'title') {
        nextDraft.title = '';
      } else if (key === 'publisher') {
        nextDraft.publisher = undefined;
      } else if (key === 'publishedDate') {
        nextDraft.publishedDate = undefined;
      } else if (key === 'artistCredit') {
        nextDraft.artistCredit = undefined;
      } else if (key === 'musicFormat') {
        nextDraft.musicFormat = undefined;
      }
    }
    if (!edited.has('copyCount') && (isMusic || this.duplicatePrefilledFields.has('copyCount'))) {
      nextDraft.copyCount = 1;
    }
    this.duplicatePrefilledFields.clear();
    return nextDraft;
  }

  private newDraftState(mediaType: CatalogKind, scanFlow: readonly ScanStageConfig[]) {
    this.duplicatePrefilledFields.clear();
    return {
      step: this.resolveInitialStep(scanFlow),
      stepHistory: [],
      draft: createDraftBook(this.state.sessionDefaults, mediaType),
      images: {},
      barcodeScanned: false,
      metadataResolved: false,
      duplicateWarning: null,
      enrichmentRunning: mediaType === 'books' && this.activeEnrichmentJobs > 0,
      ocrRunning: mediaType === 'books' && this.activeOcrJobs > 0,
    };
  }
}
