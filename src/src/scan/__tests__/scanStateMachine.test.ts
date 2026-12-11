import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfirmedBarcode } from '../../barcode/barcodeClient';
import { createBook, getBookWithMedia, listBooks } from '../../db/bookRepository';
import { LibrarinDB } from '../../db/catalogDb';
import { BarcodeFormat } from '../../types/book';
import type { ImageFilterMode } from '../../workers/vision.worker';
import {
  ScanStateMachine,
  getStepProgressInfo,
  isEditableElementFocused,
  type ScanImageProcessor,
} from '../scanStateMachine';

function makeDummyImageData(width = 40, height = 30): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 180;
    data[i + 1] = 140;
    data[i + 2] = 100;
    data[i + 3] = 255;
  }
  return {
    data,
    width,
    height,
    colorSpace: 'srgb',
  } as ImageData;
}

function makeConfirmedBarcode(
  isbn13 = '9780135957059',
  isbn10 = '0135957052',
): ConfirmedBarcode {
  return {
    barcodeText: isbn13,
    barcodeFormat: BarcodeFormat.EAN_13,
    isbn13,
    isbn10,
    position: {
      topLeft: { x: 4, y: 4 },
      topRight: { x: 24, y: 4 },
      bottomLeft: { x: 4, y: 18 },
      bottomRight: { x: 24, y: 18 },
    },
  };
}

describe('ScanStateMachine', () => {
  let testDb: LibrarinDB;
  let filterCalls: ImageFilterMode[];
  let processor: ScanImageProcessor;

  beforeEach(() => {
    testDb = new LibrarinDB(`ScanMachineTest_${crypto.randomUUID()}`);
    filterCalls = [];
    processor = {
      applyFilter: vi.fn(async (img: ImageData, mode: ImageFilterMode) => {
        filterCalls.push(mode);
        return img;
      }),
      encodeImage: vi.fn(
        async (_img: ImageData, maxDim: number, mimeType: string) =>
          new Blob([`encoded-${maxDim}`], { type: mimeType }),
      ),
    };
  });

  afterEach(async () => {
    await testDb.delete();
  });

  it('captures barcode and artwork without ISBN, OCR, enrichment, or an automatic save', async () => {
    const onBarcodeDecoded = vi.fn();
    const onOcrRequested = vi.fn();
    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      hooks: { onBarcodeDecoded, onOcrRequested },
    });
    machine.setSessionKind('music');
    const frame = makeDummyImageData();
    await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(), barcodeFormat: BarcodeFormat.QR_CODE,
    }, frame);
    expect(machine.getState().step).toBe('barcode');
    await machine.handleBarcodeDecoded(makeConfirmedBarcode(), frame);
    expect(machine.getState().step).toBe('cover');
    expect(machine.getState().draft.isbn13).toBeUndefined();
    expect(machine.getState().draft.isbn10).toBeUndefined();
    expect(await machine.canSaveMusicReview()).toBe(false);
    await machine.captureStepFrame(frame);
    machine.goToInfoPage();
    expect(machine.getState().step).toBe('review');
    expect(filterCalls).toEqual(['scanny', 'color-cover']);
    expect(onBarcodeDecoded).not.toHaveBeenCalled();
    expect(onOcrRequested).not.toHaveBeenCalled();
    expect(await testDb.books.count()).toBe(0);

    machine.updateDraft({ title: 'Release', artistCredit: 'Artist', musicFormat: 'Vinyl', publishedDate: '2026' });
    expect(await machine.canSaveMusicReview()).toBe(true);
    const saved = await machine.saveAndAdvance();
    expect(saved).toMatchObject({
      mediaType: 'music', title: 'Release', artistCredit: 'Artist', musicFormat: 'Vinyl',
      publishedDate: '2026', barcodeText: '9780135957059', enrichmentStatus: 'manual',
    });
    const record = await getBookWithMedia(saved.id, testDb);
    expect(record?.media?.barcodeThumb).toBeDefined();
    expect(record?.media?.coverThumb).toBeDefined();
    expect(machine.getState().step).toBe('barcode');
    expect(machine.getState().draft.mediaType).toBe('music');
  });

  it('scopes scanned and manually entered UPC duplicates to Music', async () => {
    const barcodeText = '012345678905';
    const barcodeFormat = BarcodeFormat.UPC_A;
    const book = await createBook({ title: 'Book', barcodeText, barcodeFormat }, undefined, testDb);
    const release = await createBook({ title: 'Release', mediaType: 'music', barcodeText, barcodeFormat }, undefined, testDb);
    const machine = new ScanStateMachine({ database: testDb, imageProcessor: processor });
    const bookMatches = await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(), barcodeText, barcodeFormat,
    });
    expect(bookMatches.map(({ id }) => id)).toEqual([book.id]);
    machine.setSessionKind('music');
    const duplicates = await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(), barcodeText, barcodeFormat,
    });
    expect(duplicates.map(({ id }) => id)).toEqual([release.id]);
    expect(machine.getState().draft.barcodeText).toBe(barcodeText);

    machine.cancelCurrentBook();
    machine.skipStep();
    await machine.captureStepFrame(makeDummyImageData());
    machine.updateDraft({ barcodeText });
    expect(await machine.canSaveMusicReview()).toBe(false);
    expect(machine.getState().duplicateWarning?.matches.map(({ id }) => id)).toEqual([release.id]);
    machine.acknowledgeDuplicateAddCopy();
    expect(await machine.canSaveMusicReview()).toBe(true);
  });

  it('requires front artwork in Music scan flow and rejects saving without it', async () => {
    const machine = new ScanStateMachine({ database: testDb, imageProcessor: processor });
    machine.setSessionKind('music');
    machine.skipStep(); // barcode -> cover
    expect(machine.getState().step).toBe('cover');
    expect(getStepProgressInfo('cover', false, machine.getState().scanFlow, 'music').isOptional).toBe(false);

    // Skipping cover is blocked for Music
    machine.skipStep();
    expect(machine.getState().step).toBe('cover');

    // Even if forced to review without artwork, save is disallowed
    machine.goToStep('review');
    expect(await machine.canSaveMusicReview()).toBe(false);
    await expect(machine.saveAndAdvance()).rejects.toThrow(/Front artwork is required/);
  });

  it('clears duplicate-derived fields on barcode retake while preserving user-edited fields', async () => {
    const existing = await createBook({
      title: 'Existing Album',
      mediaType: 'music',
      artistCredit: 'Existing Artist',
      musicFormat: 'Vinyl',
      publishedDate: '1984',
      barcodeText: '012345678905',
      barcodeFormat: BarcodeFormat.UPC_A,
      copyCount: 1,
    }, undefined, testDb);

    const frame = makeDummyImageData();
    const machine = new ScanStateMachine({ database: testDb, imageProcessor: processor });
    machine.setSessionKind('music');

    // Duplicate scan prefills fields, then Add Copy bumps copyCount
    await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(),
      barcodeText: existing.barcodeText!,
      barcodeFormat: BarcodeFormat.UPC_A,
    }, frame);
    expect(machine.getState().draft.title).toBe('Existing Album');
    expect(machine.getState().draft.artistCredit).toBe('Existing Artist');
    expect(machine.getState().draft.musicFormat).toBe('Vinyl');
    expect(machine.getState().draft.publishedDate).toBe('1984');
    machine.acknowledgeDuplicateAddCopy();
    expect(machine.getState().draft.copyCount).toBe(2);

    // User edits title; this field should be preserved on retake
    machine.updateDraft({ title: 'User Typed Title' });

    // Retake barcode -> scan a different code
    machine.retakeStep('barcode');
    expect(machine.getState().step).toBe('barcode');
    expect(machine.getState().duplicateWarning).toBeNull();
    expect(machine.getState().draft.barcodeText).toBeUndefined();
    expect(machine.getState().draft.title).toBe('User Typed Title');
    expect(machine.getState().draft.artistCredit).toBeUndefined();
    expect(machine.getState().draft.musicFormat).toBeUndefined();
    expect(machine.getState().draft.publishedDate).toBeUndefined();
    expect(machine.getState().draft.copyCount).toBe(1);

    await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(),
      barcodeText: '9999999999999',
      barcodeFormat: BarcodeFormat.EAN_13,
    }, frame);
    expect(machine.getState().draft.barcodeText).toBe('9999999999999');
    expect(machine.getState().draft.title).toBe('User Typed Title');
    expect(machine.getState().draft.artistCredit).toBeUndefined();
    expect(machine.getState().draft.copyCount).toBe(1);

    // Retake barcode again after another duplicate -> skip barcode
    machine.retakeStep('barcode');
    await machine.handleBarcodeDecoded({
      ...makeConfirmedBarcode(),
      barcodeText: existing.barcodeText!,
      barcodeFormat: BarcodeFormat.UPC_A,
    }, frame);
    machine.acknowledgeDuplicateAddCopy();
    expect(machine.getState().draft.copyCount).toBe(2);
    expect(machine.getState().draft.artistCredit).toBe('Existing Artist');

    machine.retakeStep('barcode');
    machine.skipStep();
    expect(machine.getState().step).toBe('cover');
    expect(machine.getState().draft.barcodeText).toBeUndefined();
    expect(machine.getState().draft.title).toBe('User Typed Title');
    expect(machine.getState().draft.artistCredit).toBeUndefined();
    expect(machine.getState().draft.musicFormat).toBeUndefined();
    expect(machine.getState().draft.publishedDate).toBeUndefined();
    expect(machine.getState().draft.copyCount).toBe(1);
  });

  it('keeps an unfinished same-kind scan and discards it on switching kind', async () => {
    const machine = new ScanStateMachine({ database: testDb, imageProcessor: processor });
    machine.setSessionKind('music');
    machine.skipStep();
    await machine.captureStepFrame(makeDummyImageData());
    machine.updateDraft({ title: 'In progress' });
    const unfinished = machine.getState();
    machine.setSessionKind('music');
    expect(machine.getState()).toBe(unfinished);

    machine.setSessionKind('books');
    expect(machine.getState()).toMatchObject({ step: 'barcode', stepHistory: [], images: {}, draft: { title: '', mediaType: 'books' } });
    machine.setSessionKind('music');
    expect(machine.getState().draft.id).not.toBe(unfinished.draft.id);
  });

  it('transitions barcode -> blurb -> cover -> review when barcode + metadata resolve', async () => {
    const onBarcodeDecoded = vi.fn(async () => ({
      fields: {
        title: 'The Pragmatic Programmer',
        authors: ['David Thomas', 'Andrew Hunt'],
        publisher: 'Addison-Wesley',
        publishedDate: '2019',
      },
      enrichmentStatus: 'enriched' as const,
    }));

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => true,
      hooks: { onBarcodeDecoded },
      sessionDefaults: {
        location: 'Office Shelf 2',
        tags: ['tech', 'favorites'],
      },
    });

    expect(machine.getState().step).toBe('barcode');
    expect(machine.getState().draft.location).toBe('Office Shelf 2');
    expect(machine.getState().draft.tags).toEqual(['tech', 'favorites']);

    const frame = makeDummyImageData();
    await machine.handleBarcodeDecoded(makeConfirmedBarcode(), frame);

    // Wait for async enrichment hook microtasks
    await new Promise((r) => setTimeout(r, 10));

    expect(machine.getState().step).toBe('blurb');
    expect(machine.getState().barcodeScanned).toBe(true);
    expect(machine.getState().draft.isbn13).toBe('9780135957059');
    expect(machine.getState().draft.title).toBe('The Pragmatic Programmer');
    expect(machine.getState().images.barcode).toBeDefined();

    await machine.captureStepFrame(frame);
    expect(machine.getState().step).toBe('cover');
    expect(machine.getState().images.blurb).toBeDefined();

    await machine.captureStepFrame(frame);
    expect(machine.getState().step).toBe('review');
    expect(machine.getState().images.cover).toBeDefined();

    // Filter modes: barcode='scanny', blurb='ocr-soft', cover='color-cover'
    expect(filterCalls).toEqual(['scanny', 'ocr-soft', 'color-cover']);
    expect(machine.getState().images.blurb?.full.type).toBe('image/png');
    expect(machine.getState().images.blurb?.thumb.type).toBe('image/jpeg');

    const saved = await machine.saveAndAdvance();
    expect(saved.title).toBe('The Pragmatic Programmer');
    expect(saved.location).toBe('Office Shelf 2');
    expect(saved.tags).toEqual(['tech', 'favorites']);

    const persisted = await getBookWithMedia(saved.id, testDb);
    expect(persisted?.book.isbn13).toBe('9780135957059');
    expect(persisted?.media?.coverImage).toBeDefined();
    expect(persisted?.media?.coverThumb).toBeDefined();
    expect(persisted?.media?.barcodeImage).toBeDefined();
    expect(persisted?.media?.blurbImage).toBeDefined();

    // Machine resets cleanly for next book while retaining sticky session defaults
    expect(machine.getState().step).toBe('barcode');
    expect(machine.getState().booksSavedInSession).toBe(1);
    expect(machine.getState().draft.location).toBe('Office Shelf 2');
    expect(machine.getState().draft.tags).toEqual(['tech', 'favorites']);
    expect(machine.getState().images).toEqual({});
  });

  it('automatically enters conditional info_page when barcode is skipped or offline without metadata', async () => {
    const onOcrRequested = vi.fn(async ({ target }) => {
      if (target === 'info_page') {
        return {
          ocrRawText: 'Copyright © 1984\nISBN 978-0-441-56959-5',
          fields: {
            title: 'Neuromancer',
            authors: ['William Gibson'],
            publishedDate: '1984',
          },
        };
      }
      return {
        fields: { description: 'A washed-up console cowboy...' },
      };
    });

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => false,
      hooks: { onOcrRequested },
    });

    // Skip barcode
    machine.skipStep();
    expect(machine.getState().step).toBe('blurb');

    // Capture blurb
    await machine.captureStepFrame(makeDummyImageData());
    expect(machine.getState().step).toBe('cover');

    // Capture cover -> must enter info_page because no barcode & no core metadata
    await machine.captureStepFrame(makeDummyImageData());
    expect(machine.getState().step).toBe('info_page');

    const progress = getStepProgressInfo('info_page', true);
    expect(progress.banner).toBe('Step 4 of 4: Capture Copyright / Info Page');

    // Capture info_page -> advances to review and runs OCR hook
    await machine.captureStepFrame(makeDummyImageData());
    expect(machine.getState().step).toBe('review');

    await new Promise((r) => setTimeout(r, 10));

    expect(onOcrRequested).toHaveBeenCalledTimes(2);
    expect(machine.getState().draft.title).toBe('Neuromancer');
    expect(machine.getState().draft.isbn13).toBe('9780441569595');
    expect(machine.getState().draft.description).toBe(
      'A washed-up console cowboy...',
    );
  });

  it('detects duplicate ISBN on barcode decode and supports Add Copy and Cancel actions', async () => {
    const existing = await createBook(
      {
        title: 'Dune',
        authors: ['Frank Herbert'],
        isbn13: '9780441172719',
        isbn10: '0441172717',
        barcodeText: '9780441172719',
        barcodeFormat: BarcodeFormat.EAN_13,
        copyCount: 1,
      },
      undefined,
      testDb,
    );

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => false,
    });

    const dupes = await machine.handleBarcodeDecoded(
      makeConfirmedBarcode('9780441172719', '0441172717'),
      makeDummyImageData(),
    );

    expect(dupes.map((d) => d.id)).toEqual([existing.id]);
    expect(machine.getState().duplicateWarning).not.toBeNull();
    expect(machine.getState().duplicateWarning?.acknowledged).toBe(false);
    // Pre-populates known bibliographic info from local catalog duplicate
    expect(machine.getState().draft.title).toBe('Dune');
    expect(machine.getState().draft.authors).toEqual(['Frank Herbert']);

    // Acknowledge Add Copy
    machine.acknowledgeDuplicateAddCopy();
    expect(machine.getState().duplicateWarning?.acknowledged).toBe(true);
    expect(machine.getState().draft.copyCount).toBe(2);

    // Cancel resets back to barcode without saving
    machine.cancelCurrentBook();
    expect(machine.getState().step).toBe('barcode');
    expect(machine.getState().duplicateWarning).toBeNull();
    expect((await listBooks({}, testDb)).length).toBe(1);
  });

  it('supports retake, manual info_page trigger, and preserves userEditedFields over late enrichment', async () => {
    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => true,
    });

    const draftId = machine.getState().draft.id;
    machine.updateDraft({ title: 'My Custom Title', authors: ['Jane Doe'] });
    expect(machine.getState().draft.userEditedFields).toEqual(
      expect.arrayContaining(['title', 'authors']),
    );

    // Late enrichment arrives and must NOT overwrite user-edited title/authors,
    // while still populating unedited publisher
    machine.applyExternalEnrichment(
      draftId,
      {
        title: 'API Overwrite Attempt',
        authors: ['API Author'],
        publisher: 'Penguin Books',
      },
      'enriched',
    );

    expect(machine.getState().draft.title).toBe('My Custom Title');
    expect(machine.getState().draft.authors).toEqual(['Jane Doe']);
    expect(machine.getState().draft.publisher).toBe('Penguin Books');

    // Update sticky session defaults; unedited location updates, edited fields stay intact
    machine.setSessionDefaults({
      location: 'Living Room Shelf 1',
      tags: ['sci-fi'],
    });
    expect(machine.getState().draft.location).toBe('Living Room Shelf 1');
    expect(machine.getState().draft.tags).toEqual(['sci-fi']);

    machine.skipStep(); // barcode -> cover
    await machine.captureStepFrame(makeDummyImageData()); // cover -> blurb
    machine.skipStep(); // blurb -> review (since metadataResolved is true)
    expect(machine.getState().step).toBe('review');

    // Manual trigger for Info Page from review
    machine.goToInfoPage();
    expect(machine.getState().step).toBe('info_page');

    machine.skipStep(); // info_page -> review
    expect(machine.getState().step).toBe('review');

    // Retake cover specifically
    machine.retakeStep('cover');
    expect(machine.getState().step).toBe('cover');
    expect(machine.getState().images.cover).toBeUndefined();
  });

  it('persists 3+ consecutive books with thumbnails and detects duplicate ISBN across scans', async () => {
    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => false,
      sessionDefaults: {
        location: 'Study Room Shelf A',
        tags: ['catalog-batch'],
      },
    });

    const frame = makeDummyImageData();

    // Book 1
    await machine.handleBarcodeDecoded(
      makeConfirmedBarcode('9780135957059', '0135957052'),
      frame,
    );
    machine.updateDraft({ title: 'Book One', authors: ['Author One'] });
    await machine.captureStepFrame(frame); // cover
    await machine.captureStepFrame(frame); // blurb -> review (has title + authors)
    expect(machine.getState().step).toBe('review');
    const b1 = await machine.saveAndAdvance();

    // Book 2
    await machine.handleBarcodeDecoded(
      makeConfirmedBarcode('9780441172719', '0441172717'),
      frame,
    );
    machine.updateDraft({ title: 'Book Two', authors: ['Author Two'] });
    await machine.captureStepFrame(frame); // cover
    await machine.captureStepFrame(frame); // blurb -> review
    const b2 = await machine.saveAndAdvance();

    // Book 3 (duplicate ISBN of Book 1)
    const dupes = await machine.handleBarcodeDecoded(
      makeConfirmedBarcode('9780135957059', '0135957052'),
      frame,
    );
    expect(dupes.map((d) => d.id)).toEqual([b1.id]);
    expect(machine.getState().duplicateWarning?.matches.length).toBe(1);
    machine.acknowledgeDuplicateAddCopy();
    await machine.captureStepFrame(frame); // cover
    await machine.captureStepFrame(frame); // blurb -> review
    const b3 = await machine.saveAndAdvance();

    expect(machine.getState().booksSavedInSession).toBe(3);

    const allBooks = await listBooks({}, testDb);
    expect(allBooks.length).toBe(3);
    expect(b3.copyCount).toBe(2);
    expect(b2.location).toBe('Study Room Shelf A');

    // Verify media thumbnails persisted in IndexedDB
    for (const saved of [b1, b2, b3]) {
      const withMedia = await getBookWithMedia(saved.id, testDb);
      expect(withMedia?.media?.barcodeThumb).toBeDefined();
      expect(withMedia?.media?.coverThumb).toBeDefined();
      expect(withMedia?.media?.blurbImage).toBeDefined();
    }
  });

  it('identifies focused input/textarea/select elements for keyboard shortcut suppression', () => {
    expect(isEditableElementFocused(null)).toBe(false);
    expect(isEditableElementFocused({ tagName: 'DIV' } as unknown as EventTarget)).toBe(
      false,
    );
    expect(
      isEditableElementFocused({ tagName: 'INPUT' } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableElementFocused({ tagName: 'TEXTAREA' } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableElementFocused({ tagName: 'SELECT' } as unknown as EventTarget),
    ).toBe(true);
    expect(
      isEditableElementFocused({
        tagName: 'SPAN',
        isContentEditable: true,
      } as unknown as EventTarget),
    ).toBe(true);
  });

  it('triggers online metadata lookup when info_page OCR discovers a valid ISBN and does not overwrite existing description', async () => {
    const onBarcodeDecoded = vi.fn(async ({ barcode }) => ({
      fields: {
        title: `Online Title for ${barcode.isbn13}`,
        authors: ['Online Author'],
        description: 'Authoritative API synopsis.',
        pageCount: 312,
      },
      enrichmentStatus: 'enriched' as const,
    }));

    const onOcrRequested = vi.fn(async ({ target }) => {
      if (target === 'blurb') {
        return {
          ocrRawText: 'Raw back cover OCR text',
          fields: { description: 'OCR back cover blurb' },
        };
      }
      return {
        ocrRawText: 'Copyright © 1974\nPublished by Harper & Row\nISBN 978-0-06-093546-7',
        fields: {
          isbn13: '9780060935467',
          isbn10: '0060935464',
          publishedDate: '1974',
          publisher: 'Harper & Row',
          title: 'OCR Fallback Title',
        },
      };
    });

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => true,
      hooks: { onBarcodeDecoded, onOcrRequested },
    });

    const frame = makeDummyImageData();
    machine.skipStep(); // skip barcode
    await machine.captureStepFrame(frame); // cover -> blurb
    await machine.captureStepFrame(frame); // blurb -> info_page
    expect(machine.getState().step).toBe('info_page');

    await machine.captureStepFrame(frame); // info_page -> review

    await new Promise((r) => setTimeout(r, 30));

    expect(onBarcodeDecoded).toHaveBeenCalledTimes(1);
    expect(onBarcodeDecoded.mock.calls[0]?.[0].barcode.isbn13).toBe(
      '9780060935467',
    );
    // Online enrichment upgrades unedited fields while OCR filled publisher/publishedDate/ocrRawText
    expect(machine.getState().draft.title).toBe(
      'Online Title for 9780060935467',
    );
    expect(machine.getState().draft.pageCount).toBe(312);
    expect(machine.getState().draft.publisher).toBe('Harper & Row');
    expect(machine.getState().draft.ocrRawText).toContain(
      'Raw back cover OCR text',
    );
    expect(machine.getState().ocrRunning).toBe(false);
    expect(machine.getState().enrichmentRunning).toBe(false);
  });

  it('persists late background OCR results to IndexedDB even if user saves and advances before OCR finishes', async () => {
    let resolveOcr!: (val: { ocrRawText: string; fields: { description: string } }) => void;
    const onOcrRequested = vi.fn(
      () =>
        new Promise<{ ocrRawText: string; fields: { description: string } }>(
          (resolve) => {
            resolveOcr = resolve;
          },
        ),
    );

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => false,
      hooks: { onOcrRequested },
    });

    machine.updateDraft({ title: 'Fast Scanned Book', authors: ['Quick Reader'] });
    machine.skipStep(); // barcode -> cover
    await machine.captureStepFrame(makeDummyImageData()); // cover -> blurb
    await machine.captureStepFrame(makeDummyImageData()); // blurb -> review

    expect(machine.getState().ocrRunning).toBe(true);

    // User immediately saves & advances while OCR is still running
    const saved = await machine.saveAndAdvance();
    expect(saved.description).toBeUndefined();
    expect(machine.getState().ocrRunning).toBe(true);

    // Now finish background OCR
    resolveOcr({
      ocrRawText: 'Delayed blurb raw OCR',
      fields: { description: 'Delayed blurb cleaned text' },
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(machine.getState().ocrRunning).toBe(false);
    const updatedInDb = await getBookWithMedia(saved.id, testDb);
    expect(updatedInDb?.book.description).toBe('Delayed blurb cleaned text');
    expect(updatedInDb?.book.ocrRawText).toBe('Delayed blurb raw OCR');
  });

  it('follows custom scanFlow order and skips disabled stages (e.g. barcode -> blurb -> cover, no info_page)', async () => {
    const customFlow = [
      { id: 'barcode' as const, enabled: true },
      { id: 'blurb' as const, enabled: true },
      { id: 'cover' as const, enabled: true },
      { id: 'info_page' as const, enabled: false },
    ];

    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => false,
      scanFlow: customFlow,
    });

    expect(machine.getState().step).toBe('barcode');
    expect(getStepProgressInfo('blurb', false, customFlow).banner).toBe(
      'Step 2 of 3: Capture Back Cover / Blurb',
    );
    expect(getStepProgressInfo('cover', false, customFlow).banner).toBe(
      'Step 3 of 3: Capture Front Cover',
    );

    const frame = makeDummyImageData();
    await machine.handleBarcodeDecoded(makeConfirmedBarcode(), frame);
    expect(machine.getState().step).toBe('blurb');

    await machine.captureStepFrame(frame);
    expect(machine.getState().step).toBe('cover');

    // Even while offline without metadata, disabled info_page is skipped -> review
    await machine.captureStepFrame(frame);
    expect(machine.getState().step).toBe('review');

    await machine.saveAndAdvance();
    expect(machine.getState().step).toBe('barcode');
  });

  it('updates current step when scanFlow is changed before progress or when active stage is disabled', async () => {
    const machine = new ScanStateMachine({
      database: testDb,
      imageProcessor: processor,
      isOnline: () => true,
    });

    expect(machine.getState().step).toBe('barcode');

    // Reorder before any capture -> immediately starts on first enabled stage
    machine.setScanFlow([
      { id: 'cover', enabled: true },
      { id: 'barcode', enabled: false },
      { id: 'blurb', enabled: true },
      { id: 'info_page', enabled: false },
    ]);
    expect(machine.getState().step).toBe('cover');

    // Capture cover -> moves to blurb
    await machine.captureStepFrame(makeDummyImageData());
    expect(machine.getState().step).toBe('blurb');

    // Disabling blurb while on blurb advances to review since no other enabled stages remain
    machine.setScanFlow([
      { id: 'cover', enabled: true },
      { id: 'barcode', enabled: false },
      { id: 'blurb', enabled: false },
      { id: 'info_page', enabled: false },
    ]);
    expect(machine.getState().step).toBe('review');
  });
});
