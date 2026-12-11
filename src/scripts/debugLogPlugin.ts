import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Plugin } from 'vite';

export const DEBUG_LOG_ENDPOINT = '/__debug/logs';
export const DEBUG_IMAGE_ENDPOINT = '/__debug/images';
export const DEBUG_FRESH_START_STORAGE_KEY = 'librarin.debug.freshStartToken';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_ENTRIES_PER_BATCH = 200;

export interface DebugLogEntryPayload {
  ts?: string;
  level?: string;
  source?: string;
  message?: string;
  data?: unknown;
}

export interface DebugLogBatchPayload {
  clientId?: string;
  userAgent?: string;
  entries?: DebugLogEntryPayload[];
}

export interface DebugLogServerOptions {
  enabled: boolean;
  freshStart?: boolean;
  freshStartToken?: string;
  logFilePath?: string;
  imageDirPath?: string;
  onLine?: (line: string) => void;
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error('Payload too large'));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sanitizeFileSegment(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
  return cleaned || fallback;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function formatLogLine(
  clientId: string,
  remoteAddr: string,
  entry: DebugLogEntryPayload,
): string {
  const ts = typeof entry.ts === 'string' && entry.ts ? entry.ts : new Date().toISOString();
  const level = (typeof entry.level === 'string' ? entry.level : 'info').toUpperCase().padEnd(5);
  const source = typeof entry.source === 'string' && entry.source ? entry.source : 'app';
  const message = typeof entry.message === 'string' ? entry.message : '';
  let dataSuffix = '';
  if (entry.data !== undefined) {
    try {
      dataSuffix = ` ${JSON.stringify(entry.data)}`;
    } catch {
      dataSuffix = ' [unserializable]';
    }
  }
  return `[${ts}] [${level}] [${clientId}@${remoteAddr}] [${source}] ${message}${dataSuffix}`;
}

export function createDebugLogMiddleware(options: DebugLogServerOptions) {
  let fileReady = false;
  let imageDirReady = false;
  const resolvedImageDir =
    options.imageDirPath ||
    (options.logFilePath
      ? path.join(path.dirname(options.logFilePath), 'debug-images')
      : undefined);

  const writeLine = (line: string) => {
    if (options.onLine) {
      options.onLine(line);
    } else {
      console.log(line);
    }
    if (options.logFilePath) {
      try {
        if (!fileReady) {
          fs.mkdirSync(path.dirname(options.logFilePath), { recursive: true });
          fileReady = true;
        }
        fs.appendFileSync(options.logFilePath, `${line}\n`, 'utf8');
      } catch {
        // Ignore file write errors so logging never crashes the dev server
      }
    }
  };

  return async (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ): Promise<void> => {
    const rawUrl = req.url ?? '';
    const [urlPath, queryString = ''] = rawUrl.split('?');

    if (urlPath === DEBUG_IMAGE_ENDPOINT) {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'Method not allowed' });
        return;
      }

      if (!resolvedImageDir) {
        sendJson(res, 500, { ok: false, error: 'Image directory not configured' });
        return;
      }

      let body: Buffer;
      try {
        body = await readRawBody(req, MAX_IMAGE_BYTES);
      } catch (err) {
        const status =
          err instanceof Error && err.message === 'Payload too large' ? 413 : 400;
        sendJson(res, status, { ok: false, error: 'Invalid image payload' });
        return;
      }

      if (body.length === 0) {
        sendJson(res, 400, { ok: false, error: 'Empty image payload' });
        return;
      }

      const params = new URLSearchParams(queryString);
      const clientId = sanitizeFileSegment(params.get('clientId'), 'client');
      const step = sanitizeFileSegment(params.get('step'), 'capture');
      const variant = sanitizeFileSegment(params.get('variant'), 'processed');
      const draftId = sanitizeFileSegment(params.get('draftId')?.slice(0, 8), 'draft');
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      const ext = contentType.includes('png') ? 'png' : 'jpg';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `${stamp}_${clientId}_${draftId}_${step}_${variant}.${ext}`;
      const fullPath = path.join(resolvedImageDir, filename);

      try {
        if (!imageDirReady) {
          fs.mkdirSync(resolvedImageDir, { recursive: true });
          imageDirReady = true;
        }
        fs.writeFileSync(fullPath, body);
      } catch {
        sendJson(res, 500, { ok: false, error: 'Failed to save debug image' });
        return;
      }

      const remoteAddr = req.socket?.remoteAddress?.replace(/^::ffff:/, '') || 'unknown';
      writeLine(
        formatLogLine(clientId, remoteAddr, {
          level: 'info',
          source: 'debug-image',
          message: `Saved ${step} (${variant})`,
          data: { file: filename, bytes: body.length, draftId },
        }),
      );

      sendJson(res, 200, { ok: true, file: filename, bytes: body.length });
      return;
    }

    if (urlPath !== DEBUG_LOG_ENDPOINT) {
      next();
      return;
    }

    if (req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        debugLog: true,
        debugImages: Boolean(resolvedImageDir),
        freshStartToken: options.freshStart ? options.freshStartToken : undefined,
      });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Method not allowed' });
      return;
    }

    let raw: string;
    try {
      raw = (await readRawBody(req, MAX_BODY_BYTES)).toString('utf8');
    } catch (err) {
      const status =
        err instanceof Error && err.message === 'Payload too large' ? 413 : 400;
      sendJson(res, status, { ok: false, error: 'Invalid request body' });
      return;
    }

    let payload: DebugLogBatchPayload;
    try {
      payload = JSON.parse(raw) as DebugLogBatchPayload;
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
      return;
    }

    const entries = Array.isArray(payload.entries)
      ? payload.entries.slice(0, MAX_ENTRIES_PER_BATCH)
      : [];
    const clientId =
      typeof payload.clientId === 'string' && payload.clientId
        ? payload.clientId.slice(0, 32)
        : 'client';
    const remoteAddr = req.socket?.remoteAddress?.replace(/^::ffff:/, '') || 'unknown';

    for (const entry of entries) {
      if (entry && typeof entry === 'object') {
        writeLine(formatLogLine(clientId, remoteAddr, entry));
      }
    }

    sendJson(res, 200, { ok: true, accepted: entries.length });
  };
}

function buildFreshStartBootstrapScript(token: string): string {
  const safeToken = JSON.stringify(token);
  const safeKey = JSON.stringify(DEBUG_FRESH_START_STORAGE_KEY);
  return `
<script id="librarin-debug-fresh-start">
(async function () {
  var TOKEN = ${safeToken};
  var KEY = ${safeKey};
  try {
    if (window.sessionStorage && window.sessionStorage.getItem(KEY) === TOKEN) {
      return;
    }
  } catch (e) {}

  window.__LIBRARIN_FRESH_START_PENDING__ = true;
  console.info('[debug-fresh-start] Wiping IndexedDB, storages, caches & service workers for token ' + TOKEN + '...');

  try {
    if (window.localStorage) window.localStorage.clear();
  } catch (e) {}

  try {
    if (window.sessionStorage) {
      window.sessionStorage.clear();
      window.sessionStorage.setItem(KEY, TOKEN);
    }
  } catch (e) {}

  var tasks = [];

  if (typeof indexedDB !== 'undefined') {
    var deleteDb = function (name) {
      return new Promise(function (resolve) {
        try {
          var req = indexedDB.deleteDatabase(name);
          req.onsuccess = function () { resolve(); };
          req.onerror = function () { resolve(); };
          req.onblocked = function () { resolve(); };
        } catch (e) {
          resolve();
        }
      });
    };

    tasks.push(
      (async function () {
        var names = ['LibrarinDB'];
        if (typeof indexedDB.databases === 'function') {
          try {
            var list = await indexedDB.databases();
            for (var i = 0; i < list.length; i++) {
              var n = list[i] && list[i].name;
              if (n && names.indexOf(n) === -1) names.push(n);
            }
          } catch (e) {}
        }
        await Promise.all(names.map(deleteDb));
      })()
    );
  }

  if (typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
    tasks.push(
      navigator.serviceWorker.getRegistrations().then(function (regs) {
        return Promise.all(regs.map(function (r) { return r.unregister().catch(function () {}); }));
      }).catch(function () {})
    );
  }

  if (typeof caches !== 'undefined' && caches.keys) {
    tasks.push(
      caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) { return caches.delete(k).catch(function () {}); }));
      }).catch(function () {})
    );
  }

  await Promise.race([
    Promise.all(tasks),
    new Promise(function (r) { setTimeout(r, 2500); })
  ]);

  var url = new URL(window.location.href);
  url.searchParams.set('__fresh', TOKEN);
  window.location.replace(url.toString());
})();
</script>`;
}

export function debugLogServerPlugin(options: DebugLogServerOptions): Plugin {
  const freshStartToken =
    options.freshStartToken || `boot-${Date.now().toString(36)}`;
  const resolvedOptions: DebugLogServerOptions = {
    ...options,
    freshStartToken,
  };

  return {
    name: 'librarin-debug-log-server',
    apply: 'serve',
    transformIndexHtml(html) {
      if (!resolvedOptions.enabled || !resolvedOptions.freshStart) {
        return html;
      }
      return html.replace(
        '<head>',
        `<head>${buildFreshStartBootstrapScript(freshStartToken)}`,
      );
    },
    configureServer(server) {
      if (!resolvedOptions.enabled) {
        return;
      }
      if (resolvedOptions.freshStart) {
        server.middlewares.use((_req, res, next) => {
          res.setHeader(
            'Cache-Control',
            'no-store, no-cache, must-revalidate, max-age=0',
          );
          res.setHeader('Pragma', 'no-cache');
          res.setHeader('Expires', '0');
          next();
        });
      }
      const middleware = createDebugLogMiddleware(resolvedOptions);
      server.middlewares.use((req, res, next) => {
        void middleware(req, res, next);
      });
      const imageDir =
        resolvedOptions.imageDirPath ||
        (resolvedOptions.logFilePath
          ? path.join(path.dirname(resolvedOptions.logFilePath), 'debug-images')
          : undefined);
      console.log(
        `[debug-log] Server debug logging ENABLED on ${DEBUG_LOG_ENDPOINT}${
          resolvedOptions.logFilePath ? ` (logs: ${resolvedOptions.logFilePath})` : ''
        }${imageDir ? ` (images: ${imageDir})` : ''}${
          resolvedOptions.freshStart
            ? ` [FORCE FRESH START active: token=${freshStartToken}]`
            : ''
        }`,
      );
    },
  };
}
