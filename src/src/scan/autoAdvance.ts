import type { ScanStep } from './scanStateMachine';

export interface AutoAdvanceTransitionInput {
  step: ScanStep;
  draftId: string;
  prevDraftId: string;
  autoAdvanceSeconds: number;
  paused: boolean;
}

export interface AutoAdvanceTransitionResult {
  countdownRemaining: number | null;
  paused: boolean;
}

/**
 * Computes the next review auto-advance countdown & pause state whenever the
 * scan step, draft ID, or autoAdvanceSeconds setting changes.
 *
 * A new draft resets any prior pause. Within the same draft, clicking Pause
 * persists across retakes / new photo triggers until the user clicks Resume
 * or moves on to the next book.
 */
export function resolveAutoAdvanceState(
  input: AutoAdvanceTransitionInput,
): AutoAdvanceTransitionResult {
  const isNewDraft = input.draftId !== input.prevDraftId;
  const paused = isNewDraft ? false : input.paused;

  if (input.step !== 'review') {
    return {
      countdownRemaining: null,
      paused,
    };
  }

  if (input.autoAdvanceSeconds <= 0) {
    return {
      countdownRemaining: null,
      paused,
    };
  }

  return {
    countdownRemaining: input.autoAdvanceSeconds,
    paused,
  };
}
