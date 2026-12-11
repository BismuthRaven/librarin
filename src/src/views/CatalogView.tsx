import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  BookOpen,
  Check,
  Download,
  LayoutGrid,
  Loader2,
  MapPin,
  Music2,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Table as TableIcon,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { BookEditDrawer } from '../components/BookEditDrawer';
import { ExportModal } from '../components/ExportModal';
import {
  bulkUpdateBooks,
  deleteBooks,
  getPendingEnrichmentBooks,
  listBooks,
  matchesCatalogSearch,
  updateBook,
} from '../db/bookRepository';
import { db } from '../db/catalogDb';
import {
  enrichBooksBatch,
  enrichPendingBatch,
} from '../enrichment/enrichmentService';
import type {
  BookRecord,
  CatalogKind,
  EnrichmentStatus,
  ReadStatus,
} from '../types/book';
import { useBlobUrl } from '../utils/useBlobUrl';

export type CatalogViewMode = 'table' | 'grid';

export interface ExportRequestContext {
  mediaType: CatalogKind;
  /** Books currently matching the active search/filter, or all books if no filter. */
  filteredBooks: BookRecord[];
  /** Explicit IDs selected by the user when triggered from the batch bar. */
  selectedIds?: string[];
  scope: 'all' | 'selected';
}

export interface CatalogViewProps {
  /** Optional Task 10 export menu/modal trigger slot. */
  onOpenExport?: (ctx: ExportRequestContext) => void;
  /** Optional custom Export menu node rendered in place of the default Export button. */
  exportMenuSlot?: (ctx: ExportRequestContext) => ReactNode;
  /** Optional initial book ID to open in the edit drawer (e.g. from ScanView). */
  initialEditBookId?: string | null;
  initialMediaType?: CatalogKind;
  onClearInitialEditBookId?: () => void;
}

const READ_STATUS_OPTIONS: ReadStatus[] = ['Unread', 'Reading', 'Read', 'DNF'];

const ENRICHMENT_STATUS_OPTIONS: {
  value: EnrichmentStatus;
  label: string;
}[] = [
  { value: 'pending', label: 'Pending' },
  { value: 'enriched', label: 'Enriched' },
  { value: 'partial', label: 'Partial' },
  { value: 'not_found', label: 'Not Found' },
  { value: 'manual', label: 'Manual' },
];

function CoverThumb({
  blob,
  title,
  isMusic,
  size = 'sm',
}: {
  blob?: Blob;
  title: string;
  isMusic: boolean;
  size?: 'sm' | 'lg';
}) {
  const url = useBlobUrl(blob);
  const Icon = isMusic ? Music2 : BookOpen;

  return (
    <div className={`catalog-thumb catalog-thumb--${size}`}>
      {url ? (
        <img src={url} alt={title ? `${title} cover` : 'Media cover'} loading="lazy" />
      ) : (
        <Icon size={size === 'lg' ? 28 : 16} aria-hidden="true" />
      )}
    </div>
  );
}

export function CatalogView({ initialMediaType = 'books', ...props }: CatalogViewProps) {
  const [mediaType, setMediaType] = useState<CatalogKind>(initialMediaType);
  const [selection, setSelection] = useState<Record<CatalogKind, Set<string>>>(() => ({
    books: new Set(),
    music: new Set(),
  }));
  const setSelectedIds: Dispatch<SetStateAction<Set<string>>> = (next) => {
    setSelection((previous) => ({
      ...previous,
      [mediaType]: typeof next === 'function' ? next(previous[mediaType]) : next,
    }));
  };

  return (
    <ScopedCatalogView
      key={mediaType}
      {...props}
      mediaType={mediaType}
      onMediaTypeChange={setMediaType}
      selectedIds={selection[mediaType]}
      setSelectedIds={setSelectedIds}
    />
  );
}

function ScopedCatalogView({
  onOpenExport,
  exportMenuSlot,
  initialEditBookId,
  onClearInitialEditBookId,
  mediaType,
  onMediaTypeChange,
  selectedIds,
  setSelectedIds,
}: CatalogViewProps & {
  mediaType: CatalogKind;
  onMediaTypeChange: (mediaType: CatalogKind) => void;
  selectedIds: Set<string>;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
}) {
  const isMusic = mediaType === 'music';
  const kindLabel = isMusic ? 'Audio' : 'Literature';
  const [books, setBooks] = useState<BookRecord[]>([]);
  const [coverThumbs, setCoverThumbs] = useState<Record<string, Blob>>({});
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<CatalogViewMode>('table');

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [locationFilter, setLocationFilter] = useState('');
  const [readStatusFilter, setReadStatusFilter] = useState<ReadStatus | ''>('');
  const [enrichmentFilter, setEnrichmentFilter] = useState<
    EnrichmentStatus | ''
  >('');
  const [tagFilter, setTagFilter] = useState('');

  const [editingBookId, setEditingBookId] = useState<string | 'new' | null>(
    null,
  );

  // Batch actions state
  const [batchActionMode, setBatchActionMode] = useState<
    'none' | 'location' | 'tags' | 'delete'
  >('none');
  const [batchLocationInput, setBatchLocationInput] = useState('');
  const [batchTagsInput, setBatchTagsInput] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);

  // Enrichment progress
  const [pendingCount, setPendingCount] = useState(0);
  const [enrichProgress, setEnrichProgress] = useState<{
    running: boolean;
    done: number;
    total: number;
    currentTitle: string;
  } | null>(null);
  const enrichAbortRef = useRef<AbortController | null>(null);

  const [bannerMessage, setBannerMessage] = useState<string | null>(null);
  const [exportModalState, setExportModalState] = useState<{
    open: boolean;
    books: BookRecord[];
    scopeLabel: string;
  }>({
    open: false,
    books: [],
    scopeLabel: '',
  });

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    try {
      const [allBooks, pendingBooks] = await Promise.all([
        listBooks({ mediaType }),
        isMusic ? [] : getPendingEnrichmentBooks(),
      ]);

      setBooks(allBooks);
      setPendingCount(pendingBooks.length);

      const thumbMap: Record<string, Blob> = {};
      if (allBooks.length > 0) {
        await db.media.where('bookId').anyOf(allBooks.map((b) => b.id)).each((media) => {
          if (media.coverThumb) thumbMap[media.bookId] = media.coverThumb;
        });
      }
      setCoverThumbs(thumbMap);
    } finally {
      setLoading(false);
    }
  }, [isMusic, mediaType]);

  useEffect(() => {
    loadCatalog();
  }, [loadCatalog]);

  useEffect(() => {
    if (!loading && initialEditBookId) {
      if (books.some((b) => b.id === initialEditBookId)) setEditingBookId(initialEditBookId);
      onClearInitialEditBookId?.();
    }
  }, [books, loading, initialEditBookId, onClearInitialEditBookId]);

  useEffect(() => {
    return () => {
      enrichAbortRef.current?.abort();
    };
  }, []);

  // Derive distinct filter options from all loaded books
  const { distinctLocations, distinctTags } = useMemo(() => {
    const locSet = new Set<string>();
    const tagSet = new Set<string>();
    for (const b of books) {
      if (b.location?.trim()) locSet.add(b.location.trim());
      for (const t of b.tags) {
        if (t.trim()) tagSet.add(t.trim());
      }
    }
    return {
      distinctLocations: Array.from(locSet).sort((a, b) => a.localeCompare(b)),
      distinctTags: Array.from(tagSet).sort((a, b) => a.localeCompare(b)),
    };
  }, [books]);

  const filteredBooks = useMemo(() => {
    return books.filter((b) => {
      if (locationFilter && b.location !== locationFilter) return false;
      if (readStatusFilter && b.readStatus !== readStatusFilter) return false;
      if (enrichmentFilter && b.enrichmentStatus !== enrichmentFilter) {
        return false;
      }
      if (tagFilter && !b.tags.includes(tagFilter)) return false;

      return matchesCatalogSearch(b, searchQuery);
    });
  }, [
    books,
    searchQuery,
    locationFilter,
    readStatusFilter,
    enrichmentFilter,
    tagFilter,
  ]);

  const selectedBooks = books.filter((b) => selectedIds.has(b.id));
  const scopedSelectedIds = selectedBooks.map((b) => b.id);

  const hasActiveFilters = Boolean(
    searchQuery.trim() ||
      locationFilter ||
      readStatusFilter ||
      enrichmentFilter ||
      tagFilter,
  );

  const clearFilters = () => {
    setSearchQuery('');
    setLocationFilter('');
    setReadStatusFilter('');
    setEnrichmentFilter('');
    setTagFilter('');
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const allFilteredSelected =
    filteredBooks.length > 0 &&
    filteredBooks.every((b) => selectedIds.has(b.id));

  const toggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const b of filteredBooks) next.delete(b.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const b of filteredBooks) next.add(b.id);
        return next;
      });
    }
  };

  const handleEnrichPending = async () => {
    if (isMusic || enrichProgress?.running) return;
    const controller = new AbortController();
    enrichAbortRef.current = controller;
    setBannerMessage(null);
    setEnrichProgress({
      running: true,
      done: 0,
      total: pendingCount,
      currentTitle: 'Starting…',
    });

    try {
      const summary = await enrichPendingBatch(
        (done, total, currentTitle) => {
          setEnrichProgress({
            running: true,
            done,
            total,
            currentTitle,
          });
          // Refresh rows live as each book completes
          if (done > 0) {
            void listBooks({ mediaType }).then((fresh) => {
              setBooks(fresh);
              setPendingCount(
                fresh.filter(
                  (b) =>
                    b.enrichmentStatus === 'pending' ||
                    b.enrichmentStatus === 'partial',
                ).length,
              );
            });
          }
        },
        controller.signal,
      );

      await loadCatalog();
      setBannerMessage(
        `Enrichment finished: ${summary.enriched} enriched, ${summary.partial} partial, ${summary.notFound} not found.`,
      );
    } finally {
      setEnrichProgress(null);
      enrichAbortRef.current = null;
    }
  };

  const handleCancelEnrich = () => {
    enrichAbortRef.current?.abort();
  };

  const handleBatchApplyLocation = async () => {
    if (scopedSelectedIds.length === 0) return;
    setBatchBusy(true);
    try {
      const count = await bulkUpdateBooks(scopedSelectedIds, {
        location: batchLocationInput.trim() || undefined,
      }, db, mediaType);
      await loadCatalog();
      setBatchActionMode('none');
      setBatchLocationInput('');
      setBannerMessage(`Updated location for ${count} item(s).`);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchAddTags = async () => {
    const newTags = batchTagsInput
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (selectedBooks.length === 0 || newTags.length === 0) return;

    setBatchBusy(true);
    try {
      let count = 0;
      for (const book of selectedBooks) {
        const merged = Array.from(new Set([...book.tags, ...newTags]));
        if (await updateBook(book.id, { tags: merged }, { mediaType })) count++;
      }
      await loadCatalog();
      setBatchActionMode('none');
      setBatchTagsInput('');
      setBannerMessage(`Added tags to ${count} item(s).`);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBatchReEnrich = async () => {
    if (isMusic || selectedBooks.length === 0 || enrichProgress?.running) return;

    const controller = new AbortController();
    enrichAbortRef.current = controller;
    setBannerMessage(null);
    setEnrichProgress({
      running: true,
      done: 0,
      total: selectedBooks.length,
      currentTitle: 'Starting…',
    });

    try {
      const summary = await enrichBooksBatch(
        selectedBooks,
        (done, total, currentTitle) => {
          setEnrichProgress({
            running: true,
            done,
            total,
            currentTitle,
          });
        },
        controller.signal,
      );

      await loadCatalog();
      setBannerMessage(
        `Re-enriched ${summary.processed} selected item(s): ${summary.enriched} enriched, ${summary.partial} partial, ${summary.notFound} not found.`,
      );
    } finally {
      setEnrichProgress(null);
      enrichAbortRef.current = null;
    }
  };

  const handleBatchDelete = async () => {
    if (scopedSelectedIds.length === 0) return;
    setBatchBusy(true);
    try {
      await deleteBooks(scopedSelectedIds, db, mediaType);
      setSelectedIds(new Set());
      setBatchActionMode('none');
      await loadCatalog();
      setBannerMessage(`Deleted ${scopedSelectedIds.length} item(s).`);
    } finally {
      setBatchBusy(false);
    }
  };

  const handleBookSaved = async (saved: BookRecord) => {
    await loadCatalog();
    setBannerMessage(`Saved "${saved.title}".`);
  };

  const triggerExport = (scope: 'all' | 'selected') => {
    const ctx: ExportRequestContext = {
      mediaType,
      filteredBooks,
      selectedIds: scope === 'selected' ? scopedSelectedIds : undefined,
      scope,
    };
    if (onOpenExport) {
      onOpenExport(ctx);
      return;
    }

    const booksToExport = scope === 'selected' ? selectedBooks : filteredBooks;
    const scopeLabel =
      scope === 'selected'
        ? `${booksToExport.length} selected item(s)`
        : hasActiveFilters
          ? `Filtered view (${booksToExport.length} of ${books.length} items)`
          : `${kindLabel} catalog (${booksToExport.length} items)`;

    setExportModalState({
      open: true,
      books: booksToExport,
      scopeLabel,
    });
  };

  const selectedCount = scopedSelectedIds.length;
  const untitledLabel = isMusic ? 'Untitled Release' : 'Untitled Book';

  return (
    <section className="catalog-view" aria-labelledby="catalog-heading">
      <div className="catalog-header">
        <div>
          <p className="panel-kicker">Shelf Index</p>
          <h2 id="catalog-heading" className="panel-title">
            Personal Library Catalog
            <span className="catalog-count-badge">
              {filteredBooks.length}
              {hasActiveFilters ? ` / ${books.length}` : ''}
            </span>
          </h2>
        </div>

        <div className="catalog-top-actions">
          <div className="catalog-view-toggle" role="group" aria-label="Catalog section">
            {(['books', 'music'] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={`guide-mode-btn ${mediaType === kind ? 'is-active' : ''}`}
                aria-pressed={mediaType === kind}
                disabled={batchBusy}
                onClick={() => onMediaTypeChange(kind)}
              >
                {kind === 'books' ? 'Literature' : 'Audio'}
              </button>
            ))}
          </div>

          {!isMusic && pendingCount > 0 && (
            <button
              type="button"
              className="btn-action btn-secondary"
              onClick={handleEnrichPending}
              disabled={Boolean(enrichProgress?.running)}
            >
              <Sparkles size={16} aria-hidden="true" />
              <span>Enrich Pending ({pendingCount})</span>
            </button>
          )}

          {exportMenuSlot ? (
            exportMenuSlot({ mediaType, filteredBooks, scope: 'all' })
          ) : (
            <button
              type="button"
              className="btn-action btn-secondary"
              onClick={() => triggerExport('all')}
              disabled={filteredBooks.length === 0}
            >
              <Download size={16} aria-hidden="true" />
              <span>Export</span>
            </button>
          )}

          <button
            type="button"
            className="btn-action btn-save-next"
            onClick={() => setEditingBookId('new')}
          >
            <Plus size={16} aria-hidden="true" />
            <span>{isMusic ? 'Add Release Manually' : 'Add Book Manually'}</span>
          </button>
        </div>
      </div>

      {/* Live Enrichment Progress Bar */}
      {!isMusic && enrichProgress?.running && (
        <div className="catalog-progress-bar" role="status" aria-live="polite">
          <div className="catalog-progress-info">
            <Loader2 size={16} className="spin-icon" aria-hidden="true" />
            <span>
              Enriching {enrichProgress.done} / {enrichProgress.total}:{' '}
              <strong>{enrichProgress.currentTitle}</strong>
            </span>
          </div>
          <div className="catalog-progress-track">
            <div
              className="catalog-progress-fill"
              style={{
                width: `${
                  enrichProgress.total > 0
                    ? Math.round(
                        (enrichProgress.done / enrichProgress.total) * 100,
                      )
                    : 0
                }%`,
              }}
            />
          </div>
          <button
            type="button"
            className="btn-inline-toggle"
            onClick={handleCancelEnrich}
          >
            <X size={14} aria-hidden="true" />
            Cancel
          </button>
        </div>
      )}

      {bannerMessage && (
        <div className="catalog-banner" role="status">
          <span>{bannerMessage}</span>
          <button
            type="button"
            className="catalog-banner-close"
            aria-label="Dismiss message"
            onClick={() => setBannerMessage(null)}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="catalog-toolbar">
        <div className="catalog-search-wrap">
          <Search size={16} className="catalog-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="form-input catalog-search-input"
            placeholder={isMusic
              ? 'Search title, artist, format, barcode, release date, tags, notes…'
              : 'Search title, author, ISBN, barcode, series, publisher, tags, notes…'}
            aria-label="Search catalog"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
          {searchQuery && (
            <button
              type="button"
              className="catalog-search-clear"
              aria-label="Clear search"
              onClick={() => setSearchQuery('')}
            >
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="catalog-filters-row">
          <select
            className="form-select catalog-filter-select"
            aria-label="Filter by location"
            value={locationFilter}
            onChange={(e) => setLocationFilter(e.target.value)}
          >
            <option value="">All Locations</option>
            {distinctLocations.map((loc) => (
              <option key={loc} value={loc}>
                {loc}
              </option>
            ))}
          </select>

          {!isMusic && (
            <>
              <select
                className="form-select catalog-filter-select"
                aria-label="Filter by read status"
                value={readStatusFilter}
                onChange={(e) =>
                  setReadStatusFilter(e.target.value as ReadStatus | '')
                }
              >
                <option value="">All Read Statuses</option>
                {READ_STATUS_OPTIONS.map((status) => (
                  <option key={status} value={status}>
                    {status}
                  </option>
                ))}
              </select>

              <select
                className="form-select catalog-filter-select"
                aria-label="Filter by enrichment status"
                value={enrichmentFilter}
                onChange={(e) =>
                  setEnrichmentFilter(e.target.value as EnrichmentStatus | '')
                }
              >
                <option value="">All Enrichment</option>
                {ENRICHMENT_STATUS_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </>
          )}

          <select
            className="form-select catalog-filter-select"
            aria-label="Filter by tag"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          >
            <option value="">All Tags</option>
            {distinctTags.map((tag) => (
              <option key={tag} value={tag}>
                #{tag}
              </option>
            ))}
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={clearFilters}
            >
              <X size={13} aria-hidden="true" />
              Clear filters
            </button>
          )}

          <div className="catalog-view-toggle" role="group" aria-label="View mode">
            <button
              type="button"
              className={`guide-mode-btn ${viewMode === 'table' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'table'}
              onClick={() => setViewMode('table')}
              title="Table view"
            >
              <TableIcon size={15} aria-hidden="true" />
              <span>Table</span>
            </button>
            <button
              type="button"
              className={`guide-mode-btn ${viewMode === 'grid' ? 'is-active' : ''}`}
              aria-pressed={viewMode === 'grid'}
              onClick={() => setViewMode('grid')}
              title="Grid view"
            >
              <LayoutGrid size={15} aria-hidden="true" />
              <span>Grid</span>
            </button>
          </div>
        </div>
      </div>

      {/* Multi-select & Batch Action Bar */}
      {selectedCount > 0 && (
        <div className="catalog-batch-bar" role="region" aria-label="Batch actions">
          <div className="catalog-batch-summary">
            <strong>{selectedCount}</strong> selected
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={() => {
                setSelectedIds(new Set());
                setBatchActionMode('none');
              }}
            >
              Clear
            </button>
          </div>

          <div className="catalog-batch-actions">
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={() =>
                setBatchActionMode(
                  batchActionMode === 'location' ? 'none' : 'location',
                )
              }
            >
              <MapPin size={14} aria-hidden="true" />
              Set Location
            </button>
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={() =>
                setBatchActionMode(batchActionMode === 'tags' ? 'none' : 'tags')
              }
            >
              <Tag size={14} aria-hidden="true" />
              Add Tags
            </button>
            {!isMusic && (
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={handleBatchReEnrich}
                disabled={Boolean(enrichProgress?.running)}
              >
                <RefreshCw size={14} aria-hidden="true" />
                Re-Enrich
              </button>
            )}
            <button
              type="button"
              className="btn-inline-toggle"
              onClick={() => triggerExport('selected')}
            >
              <Download size={14} aria-hidden="true" />
              Export Selected
            </button>
            <button
              type="button"
              className="btn-inline-toggle btn-inline-danger"
              onClick={() =>
                setBatchActionMode(
                  batchActionMode === 'delete' ? 'none' : 'delete',
                )
              }
            >
              <Trash2 size={14} aria-hidden="true" />
              Delete
            </button>
          </div>

          {batchActionMode === 'location' && (
            <div className="catalog-batch-popover">
              <input
                type="text"
                className="form-input form-input--compact"
                placeholder="Enter shelf / location (leave blank to clear)"
                aria-label="Bulk location"
                value={batchLocationInput}
                onChange={(e) => setBatchLocationInput(e.target.value)}
              />
              <button
                type="button"
                className="btn-inline-add"
                onClick={handleBatchApplyLocation}
                disabled={batchBusy}
              >
                <Check size={14} aria-hidden="true" />
                Apply
              </button>
            </div>
          )}

          {batchActionMode === 'tags' && (
            <div className="catalog-batch-popover">
              <input
                type="text"
                className="form-input form-input--compact"
                placeholder="Comma-separated tags to add"
                aria-label="Bulk tags"
                value={batchTagsInput}
                onChange={(e) => setBatchTagsInput(e.target.value)}
              />
              <button
                type="button"
                className="btn-inline-add"
                onClick={handleBatchAddTags}
                disabled={batchBusy || !batchTagsInput.trim()}
              >
                <Check size={14} aria-hidden="true" />
                Add Tags
              </button>
            </div>
          )}

          {batchActionMode === 'delete' && (
            <div className="catalog-batch-popover catalog-batch-popover--danger">
              <span>
                Permanently delete {selectedCount} selected item
                {selectedCount === 1 ? '' : 's'} and associated captured images?
              </span>
              <button
                type="button"
                className="btn-inline-toggle btn-inline-danger"
                onClick={handleBatchDelete}
                disabled={batchBusy}
              >
                {batchBusy ? 'Deleting…' : 'Confirm Delete'}
              </button>
              <button
                type="button"
                className="btn-inline-toggle"
                onClick={() => setBatchActionMode('none')}
                disabled={batchBusy}
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {/* Main Content: Loading / Empty / Table / Grid */}
      {loading ? (
        <div className="catalog-empty">
          <Loader2 size={24} className="spin-icon" aria-hidden="true" />
          <p>Loading catalog…</p>
        </div>
      ) : filteredBooks.length === 0 ? (
        <div className="catalog-empty">
          {isMusic ? <Music2 size={30} aria-hidden="true" /> : <BookOpen size={30} aria-hidden="true" />}
          <p>
            {books.length === 0
              ? `${kindLabel} catalog is empty. Scan an item or add ${isMusic ? 'a release' : 'a book'} manually.`
              : 'No items match your current search or filters.'}
          </p>
          {hasActiveFilters && (
            <button
              type="button"
              className="btn-action btn-secondary"
              onClick={clearFilters}
            >
              Clear Filters
            </button>
          )}
        </div>
      ) : viewMode === 'table' ? (
        <div className="catalog-table-wrap">
          <table className="catalog-table">
            <thead>
              <tr>
                <th className="col-check">
                  <input
                    type="checkbox"
                    aria-label="Select all visible items"
                    checked={allFilteredSelected}
                    onChange={toggleSelectAllFiltered}
                  />
                </th>
                <th className="col-cover">{isMusic ? 'Artwork' : 'Cover'}</th>
                <th>{isMusic ? 'Title & Artist' : 'Title & Authors'}</th>
                <th className="hide-mobile">{isMusic ? 'Barcode' : 'ISBN'}</th>
                <th className="hide-mobile">Location</th>
                <th>{isMusic ? 'Format' : 'Status'}</th>
                <th className="hide-mobile">{isMusic ? 'Release Date' : 'Enrichment'}</th>
              </tr>
            </thead>
            <tbody>
              {filteredBooks.map((book) => {
                const isSelected = selectedIds.has(book.id);
                const credit = isMusic ? book.artistCredit : book.authors.join(', ');
                return (
                  <tr
                    key={book.id}
                    className={isSelected ? 'is-selected' : undefined}
                  >
                    <td className="col-check">
                      <input
                        type="checkbox"
                        aria-label={`Select ${book.title}`}
                        checked={isSelected}
                        onChange={() => toggleSelectOne(book.id)}
                      />
                    </td>
                    <td className="col-cover">
                      <button
                        type="button"
                        className="catalog-row-trigger"
                        onClick={() => setEditingBookId(book.id)}
                        aria-label={`Inspect ${book.title}`}
                      >
                        <CoverThumb
                          blob={coverThumbs[book.id]}
                          title={book.title}
                          isMusic={isMusic}
                          size="sm"
                        />
                      </button>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="catalog-title-btn"
                        onClick={() => setEditingBookId(book.id)}
                      >
                        <span className="catalog-book-title">
                          {book.title || untitledLabel}
                        </span>
                        {credit && (
                          <span className="catalog-book-authors">{credit}</span>
                        )}
                        {book.tags.length > 0 && (
                          <span className="catalog-inline-tags">
                            {book.tags.slice(0, 3).map((t) => (
                              <span key={t} className="catalog-mini-tag">
                                #{t}
                              </span>
                            ))}
                            {book.tags.length > 3 && (
                              <span className="catalog-mini-tag">
                                +{book.tags.length - 3}
                              </span>
                            )}
                          </span>
                        )}
                      </button>
                    </td>
                    <td className="hide-mobile col-mono">
                      {(isMusic ? book.barcodeText : book.isbn13 || book.isbn10 || book.barcodeText) || '—'}
                    </td>
                    <td className="hide-mobile">
                      {book.location || <span className="text-faint">—</span>}
                    </td>
                    <td>
                      {isMusic ? book.musicFormat || '—' : (
                        <span className="read-status-pill">{book.readStatus}</span>
                      )}
                    </td>
                    <td className="hide-mobile">
                      {isMusic ? book.publishedDate || '—' : (
                        <span className={`enrichment-pill enrichment-pill--${book.enrichmentStatus}`}>
                          {book.enrichmentStatus}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="catalog-grid">
          {filteredBooks.map((book) => {
            const isSelected = selectedIds.has(book.id);
            return (
              <article
                key={book.id}
                className={`catalog-card ${isSelected ? 'is-selected' : ''}`}
              >
                <div className="catalog-card-top">
                  <input
                    type="checkbox"
                    className="catalog-card-check"
                    aria-label={`Select ${book.title}`}
                    checked={isSelected}
                    onChange={() => toggleSelectOne(book.id)}
                  />
                  {!isMusic && (
                    <span className={`enrichment-pill enrichment-pill--${book.enrichmentStatus}`}>
                      {book.enrichmentStatus}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  className="catalog-card-body"
                  onClick={() => setEditingBookId(book.id)}
                >
                  <CoverThumb
                    blob={coverThumbs[book.id]}
                    title={book.title}
                    isMusic={isMusic}
                    size="lg"
                  />
                  <h3 className="catalog-card-title">
                    {book.title || untitledLabel}
                  </h3>
                  <p className="catalog-card-authors">
                    {isMusic
                      ? book.artistCredit || 'Unknown artist'
                      : book.authors.join(', ') || 'Unknown author'}
                  </p>
                  <div className="catalog-card-meta">
                    {isMusic ? (
                      <>
                        {book.musicFormat && <span className="read-status-pill">{book.musicFormat}</span>}
                        {book.publishedDate && <span>{book.publishedDate}</span>}
                      </>
                    ) : (
                      <span className="read-status-pill">{book.readStatus}</span>
                    )}
                    {book.location && (
                      <span className="catalog-card-location">
                        {book.location}
                      </span>
                    )}
                  </div>
                </button>
              </article>
            );
          })}
        </div>
      )}

      <BookEditDrawer
        mediaType={mediaType}
        bookId={editingBookId}
        onClose={() => setEditingBookId(null)}
        onSaved={handleBookSaved}
        onMediaChanged={() => void loadCatalog()}
      />

      <ExportModal
        mediaType={mediaType}
        open={exportModalState.open}
        books={exportModalState.books}
        scopeLabel={exportModalState.scopeLabel}
        onClose={() =>
          setExportModalState((prev) => ({ ...prev, open: false }))
        }
      />
    </section>
  );
}
