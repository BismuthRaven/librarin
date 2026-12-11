import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '../../types/settings';
import { resolveAutoAdvanceState } from '../autoAdvance';

describe('autoAdvance', () => {
  it('defaults autoAdvanceSeconds to 10 seconds of grace', () => {
    expect(DEFAULT_SETTINGS.autoAdvanceSeconds).toBe(10);
  });

  it('starts countdown with configured grace seconds upon entering review', () => {
    const result = resolveAutoAdvanceState({
      step: 'review',
      draftId: 'book-1',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 10,
      paused: false,
    });

    expect(result).toEqual({
      countdownRemaining: 10,
      paused: false,
    });
  });

  it('preserves paused state across retakes and new photo triggers on the same book', () => {
    // User clicks Pause during review, then triggers a retake / Add Info Page (leaves review)
    const duringRetake = resolveAutoAdvanceState({
      step: 'cover',
      draftId: 'book-1',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 10,
      paused: true,
    });
    expect(duringRetake).toEqual({
      countdownRemaining: null,
      paused: true,
    });

    // New photo is captured and state machine advances back to review on the same draft
    const backInReview = resolveAutoAdvanceState({
      step: 'review',
      draftId: 'book-1',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 10,
      paused: duringRetake.paused,
    });
    expect(backInReview).toEqual({
      countdownRemaining: 10,
      paused: true,
    });
  });

  it('preserves paused state if autoAdvanceSeconds setting updates while paused', () => {
    const result = resolveAutoAdvanceState({
      step: 'review',
      draftId: 'book-1',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 15,
      paused: true,
    });

    expect(result).toEqual({
      countdownRemaining: 15,
      paused: true,
    });
  });

  it('resets paused state when advancing to a new book draft', () => {
    const nextBookStart = resolveAutoAdvanceState({
      step: 'barcode',
      draftId: 'book-2',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 10,
      paused: true,
    });
    expect(nextBookStart).toEqual({
      countdownRemaining: null,
      paused: false,
    });

    // Edge case: all camera stages disabled -> new draft lands directly in review
    const nextBookDirectReview = resolveAutoAdvanceState({
      step: 'review',
      draftId: 'book-2',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 10,
      paused: true,
    });
    expect(nextBookDirectReview).toEqual({
      countdownRemaining: 10,
      paused: false,
    });
  });

  it('disables countdown when autoAdvanceSeconds is 0', () => {
    const result = resolveAutoAdvanceState({
      step: 'review',
      draftId: 'book-1',
      prevDraftId: 'book-1',
      autoAdvanceSeconds: 0,
      paused: false,
    });

    expect(result).toEqual({
      countdownRemaining: null,
      paused: false,
    });
  });
});
