import { db } from '../db/catalogDb';

export const DEBUG_FRESH_START_STORAGE_KEY = 'librarin.debug.freshStartToken';
export const DEBUG_LOG_PROBE_ENDPOINT = '/__debug/logs';

export interface WipeClientDeps {
  closeDb?: () => void;
  indexedDb?: IDBFactory | null;
  localStorage?: Pick<Storage, 'clear'> | null;
  sessionStorage?: Pick<Storage, 'getItem' | 'setItem' | 'clear'> | null;
  serviceWorker?: Pick<ServiceWorkerContainer, 'getRegistrations'> | null;
  caches?: Pick<CacheStorage, 'keys' | 'delete'> | null;
  reload?: (cacheBustedUrl: string) => void;
  currentHref?: string;
}

function getDefaultDeps(): Required<WipeClientDeps> {
  return {
    closeDb: () => {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    },
    indexedDb: typeof indexedDB !== 'undefined' ? indexedDB : null,
    localStorage:
      typeof window !== 'undefined' ? window.localStorage ?? null : null,
    sessionStorage:
      typeof window !== 'undefined' ? window.sessionStorage ?? null : null,
    serviceWorker:
      typeof navigator !== 'undefined'
        ? navigator.serviceWorker ?? null
        : null,
    caches: typeof caches !== 'undefined' ? caches : null,
    reload: (url: string) => {
      if (typeof window !== 'undefined') {
        window.location.replace(url);
      }
    },
    currentHref:
      typeof window !== 'undefined'
        ? window.location.href
        : 'https://localhost/',
  };
}

function deleteDatabaseSafe(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const req = idb.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Deletes all client-side state (IndexedDB catalog + settings, localStorage,
 * sessionStorage, Cache Storage, and Service Worker registrations) and forces
 * a cache-busted reload from the server.
 */
export async function wipeAllClientDataAndReload(
  options: { preserveFreshStartToken?: string; deps?: WipeClientDeps } = {},
): Promise<void> {
  const d = { ...getDefaultDeps(), ...options.deps };

  d.closeDb();

  try {
    d.localStorage?.clear();
  } catch {
    // Ignore storage errors
  }

  try {
    d.sessionStorage?.clear();
    if (options.preserveFreshStartToken) {
      d.sessionStorage?.setItem(
        DEBUG_FRESH_START_STORAGE_KEY,
        options.preserveFreshStartToken,
      );
    }
  } catch {
    // Ignore storage errors
  }

  const tasks: Promise<unknown>[] = [];

  if (d.indexedDb) {
    const idb = d.indexedDb;
    tasks.push(
      (async () => {
        const names = new Set<string>(['LibrarinDB']);
        const idbWithDatabases = idb as IDBFactory & {
          databases?: () => Promise<Array<{ name?: string }>>;
        };
        if (typeof idbWithDatabases.databases === 'function') {
          try {
            const list = await idbWithDatabases.databases();
            for (const entry of list) {
              if (entry?.name) names.add(entry.name);
            }
          } catch {
            // Safari / restricted contexts may not support indexedDB.databases()
          }
        }
        await Promise.all(
          Array.from(names).map((name) => deleteDatabaseSafe(idb, name)),
        );
      })(),
    );
  }

  if (d.serviceWorker && typeof d.serviceWorker.getRegistrations === 'function') {
    tasks.push(
      d.serviceWorker
        .getRegistrations()
        .then((regs) =>
          Promise.all(regs.map((reg) => reg.unregister().catch(() => false))),
        )
        .catch(() => undefined),
    );
  }

  if (d.caches && typeof d.caches.keys === 'function') {
    const cacheStorage = d.caches;
    tasks.push(
      cacheStorage
        .keys()
        .then((keys) =>
          Promise.all(
            keys.map((key) => cacheStorage.delete(key).catch(() => false)),
          ),
        )
        .catch(() => undefined),
    );
  }

  await Promise.race([
    Promise.all(tasks),
    new Promise((resolve) => setTimeout(resolve, 2500)),
  ]);

  const nextUrl = new URL(d.currentHref);
  nextUrl.searchParams.set(
    '__fresh',
    options.preserveFreshStartToken || Date.now().toString(36),
  );
  d.reload(nextUrl.toString());
}

/**
 * Checks whether the local debug server is requesting a mandatory fresh start
 * (even when the initial HTML was served by a cached PWA Service Worker).
 * Returns true if a wipe + reload was triggered.
 */
export async function checkServerFreshStartDirective(
  options: {
    fetchFn?: typeof fetch;
    deps?: WipeClientDeps;
  } = {},
): Promise<boolean> {
  const fetchFn =
    options.fetchFn ??
    (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  if (!fetchFn) return false;

  const sessionStore =
    options.deps?.sessionStorage !== undefined
      ? options.deps.sessionStorage
      : typeof window !== 'undefined'
        ? window.sessionStorage ?? null
        : null;

  try {
    const response = await fetchFn(DEBUG_LOG_PROBE_ENDPOINT, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });

    if (!response.ok) return false;

    const contentType = response.headers?.get?.('content-type') ?? '';
    if (!contentType.includes('application/json')) return false;

    const body = (await response.json()) as {
      ok?: boolean;
      debugLog?: boolean;
      freshStartToken?: string;
    };

    if (!body?.ok || !body.freshStartToken) {
      return false;
    }

    const appliedToken = sessionStore?.getItem(DEBUG_FRESH_START_STORAGE_KEY);
    if (appliedToken === body.freshStartToken) {
      return false;
    }

    await wipeAllClientDataAndReload({
      preserveFreshStartToken: body.freshStartToken,
      deps: options.deps,
    });
    return true;
  } catch {
    return false;
  }
}
