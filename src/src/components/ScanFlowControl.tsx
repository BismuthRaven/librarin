import { useState, type DragEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Barcode,
  BookOpen,
  Check,
  FileText,
  GripVertical,
  Image as ImageIcon,
  RotateCcw,
} from 'lucide-react';
import {
  DEFAULT_SCAN_FLOW,
  type ScanStageConfig,
  type ScanStageId,
} from '../types/settings';
import type { ScanStep } from '../scan/scanStateMachine';

export interface ScanFlowControlProps {
  flow: ScanStageConfig[];
  currentStep: ScanStep;
  onChange: (nextFlow: ScanStageConfig[]) => void;
}

const STAGE_META: Record<
  ScanStageId,
  { label: string; description: string; icon: typeof Barcode }
> = {
  barcode: {
    label: 'Barcode',
    description: 'Scan ISBN / EAN barcode',
    icon: Barcode,
  },
  cover: {
    label: 'Cover',
    description: 'Front cover photo',
    icon: ImageIcon,
  },
  blurb: {
    label: 'Back',
    description: 'Back cover / blurb',
    icon: BookOpen,
  },
  info_page: {
    label: 'Copyright',
    description: 'Copyright / info page OCR',
    icon: FileText,
  },
};

function isDefaultFlow(flow: readonly ScanStageConfig[]): boolean {
  if (flow.length !== DEFAULT_SCAN_FLOW.length) return false;
  return flow.every(
    (s, i) =>
      s.id === DEFAULT_SCAN_FLOW[i]!.id &&
      s.enabled === DEFAULT_SCAN_FLOW[i]!.enabled,
  );
}

export function ScanFlowControl({
  flow,
  currentStep,
  onChange,
}: ScanFlowControlProps) {
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const toggleStage = (index: number) => {
    const next = flow.map((stage, i) =>
      i === index ? { ...stage, enabled: !stage.enabled } : stage,
    );
    onChange(next);
  };

  const moveStage = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      toIndex < 0 ||
      toIndex >= flow.length
    ) {
      return;
    }
    const next = [...flow];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    onChange(next);
  };

  const handleDragStart = (index: number, e: DragEvent<HTMLDivElement>) => {
    setDraggedIndex(index);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(index));
  };

  const handleDragOver = (index: number, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverIndex !== index) {
      setDragOverIndex(index);
    }
  };

  const handleDrop = (targetIndex: number, e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const raw = e.dataTransfer.getData('text/plain');
    const sourceIndex =
      draggedIndex !== null ? draggedIndex : Number.parseInt(raw, 10);
    setDraggedIndex(null);
    setDragOverIndex(null);
    if (!Number.isNaN(sourceIndex) && sourceIndex !== targetIndex) {
      moveStage(sourceIndex, targetIndex);
    }
  };

  const handleDragEnd = () => {
    setDraggedIndex(null);
    setDragOverIndex(null);
  };

  const handleReset = () => {
    onChange(DEFAULT_SCAN_FLOW.map((s) => ({ ...s })));
  };

  const enabledCount = flow.filter((s) => s.enabled).length;
  let enabledOrder = 0;

  return (
    <div className="scan-flow-bar" aria-label="Scan flow stages">
      <div className="scan-flow-header">
        <span className="scan-flow-label">
          Scan Flow{' '}
          <span className="scan-flow-hint">
            (tap to toggle, drag or arrows to reorder)
          </span>
        </span>
        {!isDefaultFlow(flow) && (
          <button
            type="button"
            className="scan-flow-reset-btn"
            onClick={handleReset}
            title="Reset scan flow to default order"
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>Reset</span>
          </button>
        )}
      </div>

      <div className="scan-flow-list" role="list">
        {flow.map((stage, index) => {
          const meta = STAGE_META[stage.id];
          const Icon = meta.icon;
          const isCurrent = currentStep === stage.id;
          const stepNum = stage.enabled ? ++enabledOrder : null;
          const isDragging = draggedIndex === index;
          const isDropTarget =
            dragOverIndex === index &&
            draggedIndex !== null &&
            draggedIndex !== index;

          return (
            <div
              key={stage.id}
              role="listitem"
              draggable
              onDragStart={(e) => handleDragStart(index, e)}
              onDragOver={(e) => handleDragOver(index, e)}
              onDrop={(e) => handleDrop(index, e)}
              onDragEnd={handleDragEnd}
              className={`scan-flow-chip ${
                stage.enabled ? 'is-enabled' : 'is-disabled'
              } ${isCurrent ? 'is-current' : ''} ${
                isDragging ? 'is-dragging' : ''
              } ${isDropTarget ? 'is-drop-target' : ''}`}
            >
              <span
                className="scan-flow-grip"
                aria-hidden="true"
                title="Drag to reorder"
              >
                <GripVertical size={13} />
              </span>

              <button
                type="button"
                className="scan-flow-toggle"
                onClick={() => toggleStage(index)}
                aria-pressed={stage.enabled}
                title={`${meta.description} — click to ${
                  stage.enabled ? 'disable' : 'enable'
                }`}
              >
                {stepNum !== null ? (
                  <span className="scan-flow-num">{stepNum}</span>
                ) : (
                  <span className="scan-flow-num is-off">–</span>
                )}
                <Icon size={13} aria-hidden="true" />
                <span className="scan-flow-name">{meta.label}</span>
                {stage.enabled && (
                  <Check
                    size={12}
                    aria-hidden="true"
                    className="scan-flow-check"
                  />
                )}
              </button>

              <div className="scan-flow-move-btns">
                <button
                  type="button"
                  className="scan-flow-move-btn"
                  onClick={() => moveStage(index, index - 1)}
                  disabled={index === 0}
                  aria-label={`Move ${meta.label} up`}
                  title="Move up"
                >
                  <ArrowUp size={12} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="scan-flow-move-btn"
                  onClick={() => moveStage(index, index + 1)}
                  disabled={index === flow.length - 1}
                  aria-label={`Move ${meta.label} down`}
                  title="Move down"
                >
                  <ArrowDown size={12} aria-hidden="true" />
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {enabledCount === 0 && (
        <p className="scan-flow-empty-note" role="status">
          All camera stages disabled — items go straight to Quick Review.
        </p>
      )}
    </div>
  );
}
