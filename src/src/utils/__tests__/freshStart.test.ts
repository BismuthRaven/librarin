import { describe, expect, it, vi } from 'vitest';
import {
  DEBUG_FRESH_START_STORAGE_KEY,
  checkServerFreshStartDirective,
  wipeAllClientDataAndReload,
} from '../freshStart';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    clear: () => {
      map.clear();
    },
  };
}

function makeJsonResponse(status: number, body: unknown, contentType = 'application/json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) =>
        name.toLowerCase() === 'content-type' ? contentType : null,
    },
    json: async () => body,
  } as unknown as Response;
}

describe('wipeAllClientDataAndReload', () => {
  it('closes DB, deletes IndexedDB databases, clears storages/caches/SWs, and reloads with cache-buster', async () => {
    const closeDb = vi.fn();
    const deletedDbs: string[] = [];
    const fakeIdb = {
      databases: vi.fn(async () => [
        { name: 'LibrarinDB' },
        { name: 'workbox-expiration' },
      ]),
      deleteDatabase: vi.fn((name: string) => {
        deletedDbs.push(name);
        const req: { onsuccess?: () => void } = {};
        queueMicrotask(() => req.onsuccess?.());
        return req as unknown as IDBOpenDBRequest;
      }),
    } as unknown as IDBFactory;

    const localStore = createMemoryStorage();
    localStore.setItem('someKey', 'value');
    const sessionStore = createMemoryStorage();
    sessionStore.setItem('librarin.debugLog.enabled', '1');

    const unregisterA = vi.fn(async () => true);
    const unregisterB = vi.fn(async () => true);
    const fakeSw = {
      getRegistrations: vi.fn(async () => [
        { unregister: unregisterA } as unknown as ServiceWorkerRegistration,
        { unregister: unregisterB } as unknown as ServiceWorkerRegistration,
      ]),
    };

    const deletedCaches: string[] = [];
    const fakeCaches = {
      keys: vi.fn(async () => ['workbox-precache-v2', 'runtime-cache']),
      delete: vi.fn(async (key: string) => {
        deletedCaches.push(key);
        return true;
      }),
    };

    let reloadedUrl = '';

    await wipeAllClientDataAndReload({
      preserveFreshStartToken: 'boot-xyz',
      deps: {
        closeDb,
        indexedDb: fakeIdb,
        localStorage: localStore,
        sessionStorage: sessionStore,
        serviceWorker: fakeSw,
        caches: fakeCaches,
        currentHref: 'https://192.168.1.10:5173/#scan',
        reload: (url) => {
          reloadedUrl = url;
        },
      },
    });

    expect(closeDb).toHaveBeenCalledTimes(1);
    expect(deletedDbs).toEqual(['LibrarinDB', 'workbox-expiration']);
    expect(localStore.map.size).toBe(0);
    expect(sessionStore.getItem('librarin.debugLog.enabled')).toBeNull();
    expect(sessionStore.getItem(DEBUG_FRESH_START_STORAGE_KEY)).toBe('boot-xyz');
    expect(unregisterA).toHaveBeenCalledTimes(1);
    expect(unregisterB).toHaveBeenCalledTimes(1);
    expect(deletedCaches).toEqual(['workbox-precache-v2', 'runtime-cache']);
    expect(reloadedUrl).toBe('https://192.168.1.10:5173/?__fresh=boot-xyz#scan');
  });
});

describe('checkServerFreshStartDirective', () => {
  it('triggers wipe + reload once per server freshStartToken and skips when already applied', async () => {
    const sessionStore = createMemoryStorage();
    const reload = vi.fn();
    const fetchFn = vi.fn(async () =>
      makeJsonResponse(200, {
        ok: true,
        debugLog: true,
        freshStartToken: 'boot-123',
      }),
    );

    const deps = {
      closeDb: vi.fn(),
      indexedDb: null,
      localStorage: createMemoryStorage(),
      sessionStorage: sessionStore,
      serviceWorker: null,
      caches: null,
      currentHref: 'https://localhost:5173/',
      reload,
    };

    // First boot: token mismatches -> wipes and reloads
    const triggered1 = await checkServerFreshStartDirective({
      fetchFn: fetchFn as unknown as typeof fetch,
      deps,
    });
    expect(triggered1).toBe(true);
    expect(reload).toHaveBeenCalledWith('https://localhost:5173/?__fresh=boot-123');
    expect(sessionStore.getItem(DEBUG_FRESH_START_STORAGE_KEY)).toBe('boot-123');

    // Second boot with same token: does NOT loop
    reload.mockClear();
    const triggered2 = await checkServerFreshStartDirective({
      fetchFn: fetchFn as unknown as typeof fetch,
      deps,
    });
    expect(triggered2).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it('does nothing when server does not advertise a freshStartToken or returns 404', async () => {
    const reload = vi.fn();
    const deps = {
      closeDb: vi.fn(),
      indexedDb: null,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      serviceWorker: null,
      caches: null,
      currentHref: 'https://localhost:5173/',
      reload,
    };

    const fetchStandardDebug = vi.fn(async () =>
      makeJsonResponse(200, { ok: true, debugLog: true }),
    );
    expect(
      await checkServerFreshStartDirective({
        fetchFn: fetchStandardDebug as unknown as typeof fetch,
        deps,
      }),
    ).toBe(false);

    const fetch404 = vi.fn(async () => makeJsonResponse(404, {}, 'text/html'));
    expect(
      await checkServerFreshStartDirective({
        fetchFn: fetch404 as unknown as typeof fetch,
        deps,
      }),
    ).toBe(false);

    expect(reload).not.toHaveBeenCalled();
  });
});
