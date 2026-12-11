import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BookRecord } from '../../types/book';
import { applyMusicBrainzMatch, lookupMusicBrainzRelease } from '../musicBrainzClient';

const UPC = '012345678905';
const EAN = `0${UPC}`;
const release = {
  id: 'release-id', barcode: EAN, title: 'Release', date: '1999-04',
  'artist-credit': [{ name: 'Credited Name', joinphrase: ' & ' }, { artist: { name: 'Second Artist' } }],
  media: [{ format: '12" Vinyl' }],
};

function searchResponse(releases: unknown[], count = releases.length) {
  return Response.json({ count, releases });
}

describe('MusicBrainz barcode lookup', () => {
  let clock = Date.now();
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    clock += 120000;
    vi.setSystemTime(clock);
  });

  afterEach(() => vi.useRealTimers());

  it.each([UPC, EAN])('maps one exact physical release for %s', async (barcode) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => searchResponse([
      { ...release, id: 'fuzzy', barcode: '012345678900' },
      { ...release, id: 'digital', media: [{ format: 'Digital Media' }] },
      release,
      { ...release, barcode: UPC },
    ]));
    expect(await lookupMusicBrainzRelease(` ${barcode} `, { fetchImpl })).toEqual({
      status: 'match', releaseId: 'release-id',
      fields: { title: 'Release', artistCredit: 'Credited Name & Second Artist', publishedDate: '1999-04', musicFormat: 'Vinyl' },
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url).split('?')[0]).toBe('https://musicbrainz.org/ws/2/release/');
    expect(new URL(String(url)).searchParams.get('query')?.split(' OR ').sort()).toEqual([
      `barcode:${EAN}`, `barcode:${UPC}`,
    ]);
    expect(init).toMatchObject({ credentials: 'omit', referrerPolicy: 'strict-origin' });
    expect(init?.headers).toBeUndefined();
  });

  it('does not add, change, or strip check digits', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => searchResponse([{ ...release, barcode: UPC }]));
    expect(await lookupMusicBrainzRelease(UPC.slice(0, -1), { fetchImpl })).toEqual({ status: 'invalid_barcode' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await lookupMusicBrainzRelease('012345678900', { fetchImpl })).toEqual({ status: 'no_match' });
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).searchParams.get('query')).toBe('barcode:012345678900 OR barcode:0012345678900');
  });

  it.each([
    ['digital only', [{ ...release, media: [{ format: 'Digital Media' }] }], 1, 'no_match'],
    ['distinct pressings', [release, { ...release, id: 'different' }], 2, 'ambiguous'],
    ['incomplete search', [release], 102, 'unavailable'],
    ['unknown exact format', [release, { ...release, id: 'unknown', media: [{}] }], 2, 'unavailable'],
  ] as const)('fails safely for %s', async (_label, releases, count, status) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => searchResponse([...releases], count));
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status });
  });

  it('does not guess a format for a mixed physical release', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => searchResponse([
      { ...release, media: [{ format: 'CD' }, { format: 'Cassette' }] },
    ]));
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toMatchObject({ status: 'match', fields: { musicFormat: undefined } });
  });

  it('keeps at most one request in flight and spaces request starts by one second', async () => {
    let respond!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => { respond = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockReturnValueOnce(pending)
      .mockImplementation(async () => searchResponse([]));
    const first = lookupMusicBrainzRelease(UPC, { fetchImpl });
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    respond(searchResponse([]));
    expect(await first).toEqual({ status: 'no_match' });
    vi.setSystemTime(Date.now() + 999);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'no_match' });
  });

  it.each([429, 503])('honors cooldown after HTTP %s without retrying automatically', async (status) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status, headers: { 'Retry-After': status === 429 ? '7' : new Date(Date.now() + 7000).toUTCString() } }))
      .mockImplementation(async () => searchResponse([]));
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    vi.setSystemTime(Date.now() + 6000);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1000);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'no_match' });
  });

  it('uses a fallback cooldown if Retry-After is not exposed, and handles network errors', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError('network error'));
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    vi.setSystemTime(Date.now() + 1000);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 4000);
    expect(await lookupMusicBrainzRelease(UPC, { fetchImpl })).toEqual({ status: 'unavailable' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

it('fills only blank, unlocked fields from a match while preserving inventory and other IDs', () => {
  const draft: BookRecord = {
    id: 'draft', mediaType: 'music', title: 'Typed while waiting', artistCredit: '',
    barcodeText: UPC, location: 'Shelf', authors: [], genres: [], tags: [], identifiers: { local: '123' },
    readStatus: 'Unread', copyCount: 1, enrichmentStatus: 'manual', userEditedFields: ['artistCredit'],
    createdAt: '', updatedAt: '',
  };
  expect(applyMusicBrainzMatch(draft, {
    status: 'match', releaseId: 'release-id',
    fields: { title: 'Provider title', artistCredit: 'Provider artist', publishedDate: '2026', musicFormat: 'Cassette' },
  })).toEqual({
    ...draft, publishedDate: '2026', musicFormat: 'Cassette', identifiers: { local: '123', musicbrainz: 'release-id' },
  });
  expect(draft.identifiers).toEqual({ local: '123' });
});