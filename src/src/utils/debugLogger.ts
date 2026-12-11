export type DebugLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface DebugLogEntry {
  ts: string;
  level: DebugLogLevel;
  source: string;
  message: string;
  data?: unknown;
}

export interface DebugLoggerState {
  enabled: boolean;
  status: 'off' | 'probing' | 'active' | 'stopped';
  statusReason?: string;
  sentCount: number;
  clientId: string;
}

export interface DebugLoggerOptions {
  endpoint?: string;
  imageEndpoint?: string;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  maxQueueSize?: number;
  fetchFn?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  clientId?: string;
}

export interface DebugImageMetadata {
  step: string;
  variant: 'raw' | 'processed';
  draftId?: string;
}

export const DEBUG_LOG_ENDPOINT = '/__debug/logs';
export const DEBUG_IMAGE_ENDPOINT = '/__debug/images';
const STORAGE_KEY = 'librarin.debugLog.enabled';
const DEFAULT_FLUSH_INTERVAL_MS = 1000;
const DEFAULT_MAX_BATCH_SIZE = 25;
const DEFAULT_MAX_QUEUE_SIZE = 200;

function generateClientId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().slice(0, 8);
    }
  } catch {
    // Fallback below
  }
  return Math.random().toString(36).slice(2, 10);
}

function getDefaultStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Ignore storage access errors (private mode / restricted environments)
  }
  return null;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack?.split('\n').slice(0, 4).join(' | '),
    };
  }
  if (depth >= 2) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 12).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 16);
    for (const [k, v] of entries) {
      out[k] = sanitizeValue(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

function formatConsoleArg(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  try {
    return JSON.stringify(sanitizeValue(arg));
  } catch {
    return String(arg);
  }
}

export class DebugLogger {
  private readonly endpoint: string;
  private readonly imageEndpoint: string;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly maxQueueSize: number;
  private readonly fetchFn: typeof fetch | null;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;

  private state: DebugLoggerState;
  private queue: DebugLogEntry[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private flushing = false;
  private listeners = new Set<(state: DebugLoggerState) => void>();

  private origConsole: {
    log: typeof console.log;
    info: typeof console.info;
    warn: typeof console.warn;
    error: typeof console.error;
  } | null = null;
  private windowErrorHandler: ((event: ErrorEvent) => void) | null = null;
  private unhandledRejectionHandler: ((event: PromiseRejectionEvent) => void) | null = null;

  constructor(options: DebugLoggerOptions = {}) {
    this.endpoint = options.endpoint ?? DEBUG_LOG_ENDPOINT;
    this.imageEndpoint = options.imageEndpoint ?? DEBUG_IMAGE_ENDPOINT;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
    this.maxQueueSize = options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE;
    this.fetchFn =
      options.fetchFn ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.storage =
      options.storage !== undefined ? options.storage : getDefaultStorage();

    this.state = {
      enabled: false,
      status: 'off',
      sentCount: 0,
      clientId: options.clientId ?? generateClientId(),
    };
  }

  getState(): DebugLoggerState {
    return { ...this.state };
  }

  subscribe(listener: (state: DebugLoggerState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  private setPersistedEnabled(enabled: boolean): void {
    try {
      if (!this.storage) return;
      if (enabled) {
        this.storage.setItem(STORAGE_KEY, '1');
      } else {
        this.storage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }

  restoreIfPreviouslyEnabled(): Promise<boolean> {
    try {
      if (this.storage?.getItem(STORAGE_KEY) === '1') {
        return this.enable();
      }
    } catch {
      // Ignore storage errors
    }
    return Promise.resolve(false);
  }

  async enable(): Promise<boolean> {
    if (this.state.enabled && this.state.status === 'active') {
      return true;
    }

    if (!this.fetchFn) {
      this.stopWithReason('Fetch API unavailable');
      return false;
    }

    this.state = {
      ...this.state,
      enabled: false,
      status: 'probing',
      statusReason: undefined,
    };
    this.emitState();

    // Probe server first so static/GitHub Pages hosts never enter an active logging loop
    try {
      const response = await this.fetchFn(this.endpoint, {
        method: 'GET',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });

      if (!response.ok) {
        this.stopWithReason(`Server not accepting debug logs (HTTP ${response.status})`);
        return false;
      }

      const contentType = response.headers?.get?.('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        this.stopWithReason('Server debug log endpoint not active');
        return false;
      }

      const body = (await response.json()) as { ok?: boolean; debugLog?: boolean };
      if (!body || body.ok !== true || body.debugLog !== true) {
        this.stopWithReason('Server debug log endpoint not active');
        return false;
      }
    } catch {
      this.stopWithReason('Debug log server unreachable');
      return false;
    }

    this.state = {
      ...this.state,
      enabled: true,
      status: 'active',
      statusReason: undefined,
    };
    this.setPersistedEnabled(true);
    this.installHooks();
    this.startFlushTimer();
    this.emitState();

    this.log('info', 'debug-logger', 'Live debug logging enabled', {
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
      url: typeof window !== 'undefined' ? window.location.href : undefined,
      online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
      viewport:
        typeof window !== 'undefined'
          ? `${window.innerWidth}x${window.innerHeight}@${window.devicePixelRatio ?? 1}x`
          : undefined,
      hardwareConcurrency:
        typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : undefined,
    });
    void this.flush();

    return true;
  }

  disable(): void {
    this.teardown();
    this.setPersistedEnabled(false);
    this.state = {
      ...this.state,
      enabled: false,
      status: 'off',
      statusReason: undefined,
    };
    this.emitState();
  }

  private stopWithReason(reason: string): void {
    this.teardown();
    this.setPersistedEnabled(false);
    this.state = {
      ...this.state,
      enabled: false,
      status: 'stopped',
      statusReason: reason,
    };
    this.emitState();
  }

  private teardown(): void {
    this.stopFlushTimer();
    this.uninstallHooks();
    this.queue = [];
  }

  log(
    level: DebugLogLevel,
    source: string,
    message: string,
    data?: unknown,
  ): void {
    if (!this.state.enabled) {
      return;
    }

    const entry: DebugLogEntry = {
      ts: new Date().toISOString(),
      level,
      source,
      message,
      ...(data !== undefined ? { data: sanitizeValue(data) } : {}),
    };

    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
    }
    this.queue.push(entry);

    if (this.queue.length >= this.maxBatchSize) {
      void this.flush();
    }
  }

  /**
   * Sends a captured image Blob to the local debug server when live debug mode is active.
   * No-ops when disabled. Stops debug logging if the server rejects or is unreachable.
   */
  async sendImage(blob: Blob, meta: DebugImageMetadata): Promise<boolean> {
    if (!this.state.enabled || !this.fetchFn || blob.size === 0) {
      return false;
    }

    const params = new URLSearchParams({
      clientId: this.state.clientId,
      step: meta.step,
      variant: meta.variant,
    });
    if (meta.draftId) {
      params.set('draftId', meta.draftId);
    }

    try {
      const response = await this.fetchFn(
        `${this.imageEndpoint}?${params.toString()}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': blob.type || 'image/jpeg',
          },
          cache: 'no-store',
          body: blob,
        },
      );

      if (!response.ok) {
        this.stopWithReason(`Image upload failed (HTTP ${response.status})`);
        return false;
      }

      return true;
    } catch {
      this.stopWithReason('Image upload failed — server unreachable');
      return false;
    }
  }

  async flush(): Promise<boolean> {
    if (!this.state.enabled || this.flushing || this.queue.length === 0) {
      return false;
    }
    if (!this.fetchFn) {
      this.stopWithReason('Fetch API unavailable');
      return false;
    }

    const batch = this.queue.splice(0, this.maxBatchSize);
    this.flushing = true;

    try {
      const response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          clientId: this.state.clientId,
          userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
          entries: batch,
        }),
      });

      if (!response.ok) {
        this.stopWithReason(`Log request failed (HTTP ${response.status})`);
        return false;
      }

      this.state = {
        ...this.state,
        sentCount: this.state.sentCount + batch.length,
      };
      this.emitState();
      return true;
    } catch {
      this.stopWithReason('Log request failed — server unreachable');
      return false;
    } finally {
      this.flushing = false;
    }
  }

  private startFlushTimer(): void {
    this.stopFlushTimer();
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
  }

  private stopFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private installHooks(): void {
    if (!this.origConsole && typeof console !== 'undefined') {
      const orig = {
        log: console.log,
        info: console.info,
        warn: console.warn,
        error: console.error,
      };
      this.origConsole = orig;

      const wrap =
        (level: DebugLogLevel, fn: (...args: unknown[]) => void) =>
        (...args: unknown[]) => {
          fn.apply(console, args);
          if (this.state.enabled) {
            const message = args.map(formatConsoleArg).join(' ');
            this.log(level, 'console', message);
          }
        };

      console.log = wrap('info', orig.log);
      console.info = wrap('info', orig.info);
      console.warn = wrap('warn', orig.warn);
      console.error = wrap('error', orig.error);
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      if (!this.windowErrorHandler) {
        this.windowErrorHandler = (event: ErrorEvent) => {
          this.log('error', 'window.error', event.message || 'Uncaught error', {
            filename: event.filename,
            lineno: event.lineno,
            colno: event.colno,
            error: event.error,
          });
        };
        window.addEventListener('error', this.windowErrorHandler);
      }

      if (!this.unhandledRejectionHandler) {
        this.unhandledRejectionHandler = (event: PromiseRejectionEvent) => {
          this.log('error', 'unhandledrejection', 'Unhandled promise rejection', {
            reason: event.reason,
          });
        };
        window.addEventListener('unhandledrejection', this.unhandledRejectionHandler);
      }
    }
  }

  private uninstallHooks(): void {
    if (this.origConsole && typeof console !== 'undefined') {
      console.log = this.origConsole.log;
      console.info = this.origConsole.info;
      console.warn = this.origConsole.warn;
      console.error = this.origConsole.error;
      this.origConsole = null;
    }

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      if (this.windowErrorHandler) {
        window.removeEventListener('error', this.windowErrorHandler);
        this.windowErrorHandler = null;
      }
      if (this.unhandledRejectionHandler) {
        window.removeEventListener(
          'unhandledrejection',
          this.unhandledRejectionHandler,
        );
        this.unhandledRejectionHandler = null;
      }
    }
  }
}

export const debugLogger = new DebugLogger();

export function isDebugLoggingEnabled(): boolean {
  return debugLogger.getState().enabled;
}

export function logDebug(
  level: DebugLogLevel,
  source: string,
  message: string,
  data?: unknown,
): void {
  debugLogger.log(level, source, message, data);
}

export function uploadDebugImage(
  blob: Blob,
  meta: DebugImageMetadata,
): void {
  if (!debugLogger.getState().enabled) return;
  void debugLogger.sendImage(blob, meta);
}
