import type { BookRecord } from '../types/book';
import { normalizeIsbn } from '../utils/isbn';

/**
 * Custom metadata API contract:
 * GET {customApiUrl}/v1/metadata?isbn={isbn}
 * Header: X-Librarin-Key: {apiKey}
 * Response 200 JSON:
 * {
 *   "rating"?: number,       // e.g. 4.32
 *   "ratingCount"?: number,  // e.g. 128450
 *   "url"?: string,          // canonical page for the edition
 *   "sourceId"?: string      // identifier within the upstream source
 * }
 */
export interface CustomApiResponse {
  rating?: number;
  ratingCount?: number;
  url?: string;
  sourceId?: string;
}

export interface CustomApiClientOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export function buildCustomApiUrl(apiUrl: string, path: string): string {
  const base = apiUrl.trim().replace(/\/+$/, '');
  return `${base}/${path.replace(/^\/+/, '')}`;
}

export async function fetchMetadataViaCustomApi(
  rawIsbn: string,
  apiUrl?: string,
  apiKey?: string,
  options: CustomApiClientOptions = {},
): Promise<Partial<BookRecord> | null> {
  const cleanApiUrl = apiUrl?.trim();
  const isbn = normalizeIsbn(rawIsbn);
  if (!cleanApiUrl || !isbn) {
    return null;
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();

  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return null;
    }
    options.signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    const requestUrl = `${buildCustomApiUrl(cleanApiUrl, 'v1/metadata')}?isbn=${encodeURIComponent(isbn)}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    const key = apiKey?.trim();
    if (key) {
      headers['X-Librarin-Key'] = key;
    }
    const response = await fetchFn(requestUrl, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });

    if (!response.ok) {
      return null;
    }

    const data = (await response.json()) as CustomApiResponse;
    const result: Partial<BookRecord> = {};

    if (typeof data.rating === 'number' && data.rating > 0) {
      result.ratingExternal = data.rating;
      result.ratingSource = 'custom_api';
    }
    if (typeof data.ratingCount === 'number' && data.ratingCount >= 0) {
      result.ratingCount = data.ratingCount;
      if (!result.ratingSource && result.ratingExternal !== undefined) {
        result.ratingSource = 'custom_api';
      }
    }
    if (typeof data.url === 'string' && data.url.trim()) {
      result.externalUrl = data.url.trim();
    }
    if (typeof data.sourceId === 'string' && data.sourceId.trim()) {
      result.identifiers = { source: data.sourceId.trim() };
    }

    const hasData =
      result.ratingExternal !== undefined ||
      result.ratingCount !== undefined ||
      Boolean(result.externalUrl) ||
      Boolean(result.identifiers);

    return hasData ? result : null;
  } catch {
    // Silent graceful fallback on network error, timeout, or rate-limit
    return null;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}
