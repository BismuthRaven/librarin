import { retailBarcodeVariants } from '../barcode/barcodeFormats';
import type { BookRecord, MusicFormat } from '../types/book';

interface ReleaseFields {
  title?: string;
  artistCredit?: string;
  publishedDate?: string;
  musicFormat?: MusicFormat;
}

interface MusicBrainzRelease {
  id?: string;
  barcode?: string;
  title?: string;
  date?: string;
  'artist-credit'?: { name?: string; artist?: { name?: string }; joinphrase?: string }[];
  media?: { format?: string }[];
}

export type MusicBrainzResult =
  | { status: 'match'; releaseId: string; fields: ReleaseFields }
  | { status: 'invalid_barcode' | 'no_match' | 'ambiguous' | 'unavailable' };

const PAGE_SIZE = 100;
const MIN_REQUEST_INTERVAL_MS = 1000;
const FALLBACK_COOLDOWN_MS = 5000;
let nextRequestAt = 0;
let requestInFlight = false;

function physicalFormat(format?: string): MusicFormat | undefined {
  if (format?.endsWith('Vinyl')) return 'Vinyl';
  if (format === 'Cassette') return 'Cassette';
  if (format === 'CD' || format === 'CD-R' || format === 'CD-RW' || format === 'Enhanced CD' || format === '8cm CD') return 'CD';
  return undefined;
}

function readRetryAfter(header: string | null, now: number): number {
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  const date = header ? Date.parse(header) : NaN;
  return Number.isFinite(date) ? date - now : FALLBACK_COOLDOWN_MS;
}

export async function lookupMusicBrainzRelease(
  barcode: string,
  { signal, fetchImpl = fetch }: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<MusicBrainzResult> {
  const variants = retailBarcodeVariants(barcode);
  if (!variants.length) return { status: 'invalid_barcode' };
  const now = Date.now();
  if (signal?.aborted || requestInFlight || now < nextRequestAt) return { status: 'unavailable' };

  const url = new URL('https://musicbrainz.org/ws/2/release/');
  url.search = new URLSearchParams({
    query: variants.map((value) => `barcode:${value}`).join(' OR '),
    fmt: 'json',
    limit: String(PAGE_SIZE),
  }).toString();

  nextRequestAt = now + MIN_REQUEST_INTERVAL_MS;
  requestInFlight = true;
  try {
    const timeout = AbortSignal.timeout(10000);
    // Use the deployment origin as the referrer; avoid custom headers and CORS preflights.
    const response = await fetchImpl(url, {
      credentials: 'omit',
      referrerPolicy: 'strict-origin',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 429 || response.status === 503) {
      const receivedAt = Date.now();
      nextRequestAt = receivedAt + Math.max(
        MIN_REQUEST_INTERVAL_MS,
        readRetryAfter(response.headers.get('Retry-After'), receivedAt),
      );
    }
    if (!response.ok) return { status: 'unavailable' };

    const { count, releases } = await response.json() as { count?: number; releases?: MusicBrainzRelease[] };
    if (!Array.isArray(releases) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < releases.length) {
      return { status: 'unavailable' };
    }

    const matches = new Map<string, ReleaseFields>();
    let unverified = count > releases.length;
    for (const release of releases) {
      if (!variants.includes(release.barcode?.trim() ?? '')) continue;
      const media = release.media ?? [];
      const formats = media.map(({ format }) => physicalFormat(format));
      const physical = formats.find((format) => format !== undefined);
      if (!physical && (!media.length || media.some(({ format }) => format !== 'Digital Media'))) {
        unverified = true;
      }
      if (!physical) continue;
      if (!release.id) {
        unverified = true;
        continue;
      }
      matches.set(release.id, {
        title: release.title?.trim() || undefined,
        artistCredit: release['artist-credit']?.map(({ name, artist, joinphrase }) =>
          `${name ?? artist?.name ?? ''}${joinphrase ?? ''}`
        ).join('').trim() || undefined,
        publishedDate: release.date?.trim() || undefined,
        musicFormat: formats.every((format) => format === physical) ? physical : undefined,
      });
    }
    if (matches.size > 1) return { status: 'ambiguous' };
    if (unverified) return { status: 'unavailable' };
    const match = matches.entries().next().value;
    return match ? { status: 'match', releaseId: match[0], fields: match[1] } : { status: 'no_match' };
  } catch {
    return { status: 'unavailable' };
  } finally {
    requestInFlight = false;
  }
}

export function applyMusicBrainzMatch(
  draft: BookRecord,
  match: Extract<MusicBrainzResult, { status: 'match' }>,
): BookRecord {
  const next = { ...draft, identifiers: { ...draft.identifiers, musicbrainz: match.releaseId } };
  for (const key of ['title', 'artistCredit', 'publishedDate', 'musicFormat'] as const) {
    const value = match.fields[key];
    if (value && !draft[key]?.trim() && !draft.userEditedFields.includes(key)) {
      Object.assign(next, { [key]: value });
    }
  }
  return next;
}