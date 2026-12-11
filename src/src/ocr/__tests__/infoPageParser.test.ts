import { describe, expect, it, vi } from 'vitest';
import { cleanBlurbText, parseCopyrightPage } from '../infoPageParser';
import {
  OcrService,
  getLocalOcrAssetPaths,
  type OcrWorkerLike,
} from '../ocrService';
import type { OcrWorkerRequest, OcrWorkerResponse } from '../../workers/ocr.worker';

describe('parseCopyrightPage', () => {
  it('extracts ISBN-13, ISBN-10, publisher, year, title, and author from a standard trade paperback copyright page', () => {
    const sample = `
      THE LEFT HAND OF DARKNESS
      Copyright © 1969 by Ursula K. Le Guin
      All rights reserved. No part of this book may be reproduced in any form.
      Published by Ace Books, an imprint of Penguin Random House LLC.
      ISBN 978-0-441-47812-5
      ISBN 0-441-47812-3
      Printed in the United States of America
      10 9 8 7 6 5 4 3 2 1
    `;

    const parsed = parseCopyrightPage(sample);
    expect(parsed.isbn13).toBe('9780441478125');
    expect(parsed.isbn10).toBe('0441478123');
    expect(parsed.publishedDate).toBe('1969');
    expect(parsed.publisher).toBe('Ace Books');
    expect(parsed.authors).toEqual(['Ursula K. Le Guin']);
    expect(parsed.title).toBe('The Left Hand of Darkness');
  });

  it('handles UK-style "First published YYYY by ..." and derives ISBN-10 from ISBN-13', () => {
    const sample = `
      | ~ *
      First published in Great Britain in 2001 by Bloomsbury Publishing Plc
      Text copyright (c) 2001 Neil Gaiman
      The moral right of the author has been asserted.
      ISBN-13: 978-0-7475-5819-4
      Typeset in Sabon
      Printed and bound in Great Britain
    `;

    const parsed = parseCopyrightPage(sample);
    expect(parsed.publishedDate).toBe('2001');
    expect(parsed.publisher).toBe('Bloomsbury Publishing Plc');
    expect(parsed.authors).toEqual(['Neil Gaiman']);
    expect(parsed.isbn13).toBe('9780747558194');
    expect(parsed.isbn10).toBe('0747558191');
  });

  it('extracts metadata from noisy Library of Congress CIP blocks with standalone University Press line', () => {
    const sample = `
      DESIGNING DATA-INTENSIVE APPLICATIONS
      by Martin Kleppmann

      © 2017 Martin Kleppmann. All rights reserved.
      O'Reilly Media
      1005 Gravenstein Highway North, Sebastopol, CA 95472.

      Library of Congress Cataloging-in-Publication Data
      ISBN: 978-1-449-37332-0
    `;

    const parsed = parseCopyrightPage(sample);
    expect(parsed.title).toBe('Designing Data-intensive Applications');
    expect(parsed.authors).toEqual(['Martin Kleppmann']);
    expect(parsed.publishedDate).toBe('2017');
    expect(parsed.isbn13).toBe('9781449373320');
    expect(parsed.isbn10).toBe('1449373321');
    expect(parsed.publisher).toContain("O'Reilly");
  });

  it('repairs common OCR O/0 and I/1 confusions in ISBN lines while rejecting invalid check digits', () => {
    const noisyIsbnSample = `
      Published by MIT Press, Cambridge, MA
      Copyright © 1996
      ISBN 978-O-262-51O87-5
    `;
    // Check digit for 9780262510875:
    // 9*1 + 7*3 + 8*1 + 0*3 + 2*1 + 6*3 + 2*1 + 5*3 + 1*1 + 0*3 + 8*1 + 7*3 = 9+21+8+0+2+18+2+15+1+0+8+21 = 105 -> check = 5 (valid!)
    const parsed = parseCopyrightPage(noisyIsbnSample);
    expect(parsed.isbn13).toBe('9780262510875');
    expect(parsed.isbn10).toBe('0262510871');
    expect(parsed.publisher).toBe('MIT Press');
    expect(parsed.publishedDate).toBe('1996');

    const bogusCheckDigitSample = `
      Copyright © 1988
      Oxford University Press
      ISBN 978-0-262-51087-9
    `;
    const bogusParsed = parseCopyrightPage(bogusCheckDigitSample);
    expect(bogusParsed.isbn13).toBeUndefined();
    expect(bogusParsed.isbn10).toBeUndefined();
    expect(bogusParsed.publisher).toBe('Oxford University Press');
    expect(bogusParsed.publishedDate).toBe('1988');
  });

  it('does not confuse corporate copyright holders with human authors', () => {
    const sample = `
      Copyright © 2019 by Penguin Random House LLC
      All rights reserved.
      Vintage Books
      ISBN 978-0-525-56503-1
    `;

    const parsed = parseCopyrightPage(sample);
    expect(parsed.authors).toBeUndefined();
    expect(parsed.publisher).toBe('Vintage Books');
    expect(parsed.publishedDate).toBe('2019');
  });
});

describe('cleanBlurbText', () => {
  it('rejoins hyphenated line breaks, unwraps hard newlines, preserves paragraphs, and strips barcode/price noise', () => {
    const rawBlurb = `
      |  An extraor-
      dinary journey across a forgot-
      ten continent where ancient machines still hum
      beneath the desert sands.  |

      When a young cartog-
      rapher uncovers a map that should not exist, she must
      choose between empire and survival.

      ISBN 978-0-316-76948-8
      US $16.99 / CAN $22.99
      9780316769488
      www.orbitbooks.net
      Cover design by Lauren Panepinto
      | || |
    `;

    const cleaned = cleanBlurbText(rawBlurb);
    expect(cleaned).toBe(
      'An extraordinary journey across a forgotten continent where ancient machines still hum beneath the desert sands.\n\n' +
        'When a young cartographer uncovers a map that should not exist, she must choose between empire and survival.',
    );
  });

  it('preserves intentional compound hyphens when the next word is capitalized', () => {
    const raw = `A gripping Anglo-\nSaxon chronicle of kingdoms in turmoil.`;
    expect(cleanBlurbText(raw)).toBe(
      'A gripping Anglo- Saxon chronicle of kingdoms in turmoil.',
    );
  });
});

describe('OcrService (local paths & serialization)', () => {
  it('resolves local BASE_URL-aware ONNX model, dictionary, and WASM paths with zero CDN hosts', () => {
    const paths = getLocalOcrAssetPaths();
    expect(paths.wasmBasePath).toContain('ocr/');
    expect(paths.detModelUrl).toContain('ocr/det.onnx');
    expect(paths.recModelUrl).toContain('ocr/rec.onnx');
    expect(paths.dictUrl).toContain('ocr/dict.txt');

    for (const url of [
      paths.wasmBasePath,
      paths.detModelUrl,
      paths.recModelUrl,
      paths.dictUrl,
    ]) {
      expect(url).not.toMatch(/jsdelivr|unpkg|projectnaptha|huggingface/i);
    }
  });

  it('lazily initializes a singleton worker and serializes concurrent recognizeText calls (concurrency = 1)', async () => {
    const executionOrder: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    const fakeWorker: OcrWorkerLike & { terminate: ReturnType<typeof vi.fn> } = {
      onmessage: null,
      onerror: null,
      terminate: vi.fn(),
      postMessage(req: OcrWorkerRequest) {
        if (req.type !== 'recognize') return;
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        const label = `${req.width}x${req.height}`;
        executionOrder.push(`start:${label}`);
        setTimeout(() => {
          executionOrder.push(`end:${label}`);
          activeCount -= 1;
          fakeWorker.onmessage?.({
            data: {
              id: req.id,
              type: 'recognizeResult',
              text: `recognized:${label}`,
              confidence: 91.5,
              lines: [
                {
                  text: `recognized:${label}`,
                  confidence: 91.5,
                  box: [0, 0, req.width, req.height],
                },
              ],
            } satisfies OcrWorkerResponse,
          } as MessageEvent<OcrWorkerResponse>);
        }, 15);
      },
    };

    const createWorkerMock = vi.fn(() => fakeWorker);

    const service = new OcrService({
      createWorkerFn: createWorkerMock,
      blobToImageDataFn: async (blob) => {
        const label = await blob.text();
        const dim = label === 'first' ? 4 : 6;
        return {
          data: new Uint8ClampedArray(dim * dim * 4),
          width: dim,
          height: dim,
          colorSpace: 'srgb',
        } as ImageData;
      },
    });

    // Worker must not be created until first recognizeText call
    expect(createWorkerMock).not.toHaveBeenCalled();

    const p1 = service.recognizeText(new Blob(['first']));
    const p2 = service.recognizeText(new Blob(['second']));
    const p3 = service.recognizeText({
      data: new Uint8ClampedArray(16),
      width: 2,
      height: 2,
      colorSpace: 'srgb',
    } as ImageData);

    expect(service.getPendingCount()).toBe(3);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);

    expect(createWorkerMock).toHaveBeenCalledTimes(1);
    expect(maxConcurrent).toBe(1);
    expect(executionOrder).toEqual([
      'start:4x4',
      'end:4x4',
      'start:6x6',
      'end:6x6',
      'start:2x2',
      'end:2x2',
    ]);
    expect(r1.text).toBe('recognized:4x4');
    expect(r1.confidence).toBe(91.5);
    expect(r2.text).toBe('recognized:6x6');
    expect(r3.text).toBe('recognized:2x2');
    expect(service.getPendingCount()).toBe(0);

    await service.dispose();
    expect(fakeWorker.terminate).toHaveBeenCalledTimes(1);
  });
});
