import { useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CheckSquare,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
  Share2,
  Square,
  X,
} from 'lucide-react';
import { getSettings } from '../db/bookRepository';
import { db } from '../db/catalogDb';
import {
  filterExportRecords,
  getExportColumns,
  resolveExportColumns,
} from '../export/exportColumns';
import { generateCalibreCsv } from '../export/csvExporter';
import { generateXlsxBuffer } from '../export/xlsxExporter';
import { generateZipBundle } from '../export/zipExporter';
import type { BookMedia, BookRecord, CatalogKind } from '../types/book';

export type ExportFormat = 'xlsx' | 'zip' | 'csv';

export interface ExportModalProps {
  open: boolean;
  books: BookRecord[];
  mediaType?: CatalogKind;
  scopeLabel: string;
  onClose: () => void;
}

const FORMAT_OPTIONS: {
  id: ExportFormat;
  label: string;
  ext: string;
  description: string;
  icon: typeof FileSpreadsheet;
}[] = [
  {
    id: 'xlsx',
    label: 'Excel Spreadsheet (.xlsx)',
    ext: 'xlsx',
    description:
      'Styled headers, frozen top row, filters, and embedded cover & barcode thumbnails.',
    icon: FileSpreadsheet,
  },
  {
    id: 'zip',
    label: 'Full Archive Bundle (.zip)',
    ext: 'zip',
    description:
      'Spreadsheet with image path columns plus full-resolution cover, barcode, blurb, and info-page photos.',
    icon: Archive,
  },
  {
    id: 'csv',
    label: 'Calibre-Compatible CSV (.csv)',
    ext: 'csv',
    description:
      'RFC 4180 UTF-8 CSV with BOM for Calibre, spreadsheet, or catalog app import.',
    icon: FileText,
  },
];

function getTodayDateString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function ExportModal({ mediaType = 'books', ...props }: ExportModalProps) {
  return <ScopedExportModal key={mediaType} {...props} mediaType={mediaType} />;
}

function ScopedExportModal({
  open,
  books: records,
  mediaType,
  scopeLabel,
  onClose,
}: ExportModalProps & { mediaType: CatalogKind }) {
  const books = useMemo(() => filterExportRecords(records, mediaType), [records, mediaType]);
  const availableColumns = getExportColumns(mediaType);
  const formatOptions = mediaType === 'music'
    ? FORMAT_OPTIONS.filter((opt) => opt.id !== 'csv')
    : FORMAT_OPTIONS;
  const [format, setFormat] = useState<ExportFormat>('xlsx');
  const [selectedColumns, setSelectedColumns] = useState<string[]>(() =>
    resolveExportColumns(undefined, mediaType).map((c) => c.id),
  );
  const [includeThumbnails, setIncludeThumbnails] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [thumbnailScale, setThumbnailScale] = useState<{
    width: number;
    height: number;
  }>({ width: 54, height: 76 });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setStatusMsg(null);
    setProgress(null);

    let cancelled = false;
    void (async () => {
      try {
        const settings = await getSettings();
        if (cancelled) return;
        if (mediaType === 'books' && settings.defaultExportColumns.length > 0) {
          setSelectedColumns(resolveExportColumns(settings.defaultExportColumns).map((c) => c.id));
        }
        setThumbnailScale({
          width: Math.max(32, Math.round(settings.thumbnailWidth * 0.45)),
          height: Math.max(44, Math.round(settings.thumbnailHeight * 0.475)),
        });
      } catch {
        // Keep current defaults if settings read fails
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, mediaType]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !exporting) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, exporting, onClose]);

  const canUseNativeShare = useMemo(() => {
    if (typeof navigator === 'undefined') return false;
    return typeof navigator.share === 'function';
  }, []);

  if (!open) return null;

  const selectedSet = new Set(selectedColumns);

  const toggleColumn = (id: string) => {
    setSelectedColumns((prev) =>
      prev.includes(id) ? prev.filter((c) => c !== id) : [...prev, id],
    );
  };

  const selectDefaultColumns = () => {
    setSelectedColumns(resolveExportColumns(undefined, mediaType).map((c) => c.id));
  };

  const selectAllColumns = () => {
    setSelectedColumns(availableColumns.map((c) => c.id));
  };

  const buildExportBlob = async (): Promise<{
    blob: Blob;
    filename: string;
    mimeType: string;
  }> => {
    const dateStr = getTodayDateString();
    const filename = `librarin-catalog-${dateStr}.${format}`;

    if (format === 'csv') {
      const csvText = generateCalibreCsv(books);
      const mimeType = 'text/csv;charset=utf-8';
      return {
        blob: new Blob([csvText], { type: mimeType }),
        filename,
        mimeType,
      };
    }

    const mediaMap = new Map<string, BookMedia>();
    const ids = books.map((b) => b.id);
    const mediaRows = await db.media.bulkGet(ids);
    for (const row of mediaRows) {
      if (row) {
        mediaMap.set(row.bookId, row);
      }
    }

    if (format === 'xlsx') {
      const buffer = await generateXlsxBuffer(books, mediaMap, {
        mediaType,
        columns: selectedColumns,
        includeThumbnails,
        coverThumbSize: thumbnailScale,
        onProgress: (done, total) => setProgress({ done, total }),
      });
      const mimeType =
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      return {
        blob: new Blob([buffer], { type: mimeType }),
        filename,
        mimeType,
      };
    }

    const zipBlob = await generateZipBundle(books, mediaMap, {
      mediaType,
      columns: selectedColumns,
      includeThumbnails,
      coverThumbSize: thumbnailScale,
      onProgress: (done, total) => setProgress({ done, total }),
    });
    return {
      blob: zipBlob,
      filename,
      mimeType: 'application/zip',
    };
  };

  const handleExport = async (mode: 'download' | 'share') => {
    if (books.length === 0 || exporting) return;
    setExporting(true);
    setErrorMsg(null);
    setStatusMsg(null);
    setProgress({ done: 0, total: books.length });

    try {
      const { blob, filename, mimeType } = await buildExportBlob();

      if (mode === 'share' && typeof navigator !== 'undefined' && navigator.share) {
        const file = new File([blob], filename, { type: mimeType });
        if (navigator.canShare?.({ files: [file] })) {
          await navigator.share({
            files: [file],
            title: 'Librarin Catalog Export',
          });
          setStatusMsg(`Shared ${filename}`);
          return;
        }
      }

      triggerBrowserDownload(blob, filename);
      setStatusMsg(`Downloaded ${filename}`);
    } catch (err) {
      // Ignore user-cancelled share sheets
      if (err instanceof Error && err.name === 'AbortError') {
        setStatusMsg('Share cancelled.');
      } else {
        setErrorMsg(
          err instanceof Error ? err.message : 'Failed to generate export.',
        );
      }
    } finally {
      setExporting(false);
    }
  };

  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.done / progress.total) * 100))
      : 0;

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !exporting) onClose();
      }}
    >
      <div
        className="export-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-modal-title"
      >
        <div className="drawer-header">
          <div className="drawer-header-text">
            <p className="panel-kicker">On-Demand Export</p>
            <h3 id="export-modal-title" className="drawer-title">
              Export {books.length} {books.length === 1 ? 'Item' : 'Items'}
            </h3>
            <p className="drawer-subtitle">{scopeLabel}</p>
          </div>
          <button
            type="button"
            className="drawer-close-btn"
            aria-label="Close export modal"
            onClick={onClose}
            disabled={exporting}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="export-modal-body">
          {/* Format Selection */}
          <fieldset className="export-fieldset">
            <legend className="export-legend">Export Format</legend>
            <div className="export-format-list">
              {formatOptions.map((opt) => {
                const Icon = opt.icon;
                const active = format === opt.id;
                return (
                  <label
                    key={opt.id}
                    className={`export-format-card ${active ? 'is-selected' : ''}`}
                  >
                    <input
                      type="radio"
                      name="export-format"
                      value={opt.id}
                      checked={active}
                      onChange={() => setFormat(opt.id)}
                      disabled={exporting}
                    />
                    <Icon size={20} className="export-format-icon" aria-hidden="true" />
                    <div className="export-format-text">
                      <span className="export-format-title">{opt.label}</span>
                      <span className="export-format-desc">{opt.description}</span>
                    </div>
                  </label>
                );
              })}
            </div>
          </fieldset>

          {/* Column Selection for .xlsx and .zip */}
          {format !== 'csv' ? (
            <div className="export-columns-section">
              <div className="export-columns-header">
                <span className="export-legend">
                  Spreadsheet Columns ({selectedColumns.length} selected)
                </span>
                <div className="export-columns-actions">
                  <button
                    type="button"
                    className="btn-inline-toggle"
                    onClick={selectDefaultColumns}
                    disabled={exporting}
                  >
                    Defaults
                  </button>
                  <button
                    type="button"
                    className="btn-inline-toggle"
                    onClick={selectAllColumns}
                    disabled={exporting}
                  >
                    Select All
                  </button>
                </div>
              </div>

              <label className="export-thumb-toggle">
                <input
                  type="checkbox"
                  checked={includeThumbnails}
                  onChange={(e) => setIncludeThumbnails(e.target.checked)}
                  disabled={exporting}
                />
                <span>Embed cover &amp; barcode thumbnails in worksheet</span>
              </label>

              <div className="export-columns-grid">
                {availableColumns.map((col) => {
                  const checked = selectedSet.has(col.id);
                  return (
                    <button
                      key={col.id}
                      type="button"
                      className={`export-col-chip ${checked ? 'is-checked' : ''}`}
                      onClick={() => toggleColumn(col.id)}
                      disabled={exporting}
                      aria-pressed={checked}
                    >
                      {checked ? (
                        <CheckSquare size={14} aria-hidden="true" />
                      ) : (
                        <Square size={14} aria-hidden="true" />
                      )}
                      <span>{col.header}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <p className="export-csv-note">
              Calibre CSV exports a fixed set of 14 standard columns (title,
              authors, isbn, publisher, pubdate, series, series_index, tags,
              comments, rating, identifiers, location, format, condition) with
              UTF-8 BOM encoding.
            </p>
          )}

          {exporting && progress && (
            <div className="catalog-progress-bar" role="status" aria-live="polite">
              <div className="catalog-progress-info">
                <Loader2 size={16} className="spin-icon" aria-hidden="true" />
                <span>
                  Generating {format.toUpperCase()}… {progressPct}%
                </span>
              </div>
              <div className="catalog-progress-track">
                <div
                  className="catalog-progress-fill"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
            </div>
          )}

          {errorMsg && (
            <div className="drawer-error" role="alert">
              {errorMsg}
            </div>
          )}

          {statusMsg && !errorMsg && (
            <div className="catalog-banner" role="status">
              <span>{statusMsg}</span>
            </div>
          )}
        </div>

        <div className="export-modal-footer">
          <button
            type="button"
            className="btn-action btn-secondary"
            onClick={onClose}
            disabled={exporting}
          >
            Close
          </button>

          <div className="export-footer-primary">
            {canUseNativeShare && (
              <button
                type="button"
                className="btn-action btn-secondary"
                onClick={() => handleExport('share')}
                disabled={exporting || books.length === 0}
              >
                <Share2 size={16} aria-hidden="true" />
                <span>Share</span>
              </button>
            )}

            <button
              type="button"
              className="btn-action btn-save-next"
              onClick={() => handleExport('download')}
              disabled={exporting || books.length === 0}
            >
              {exporting ? (
                <Loader2 size={16} className="spin-icon" aria-hidden="true" />
              ) : (
                <Download size={16} aria-hidden="true" />
              )}
              <span>Download .{format}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
