import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { requestPersistentStorage } from './db/bookRepository';
import { debugLogger } from './utils/debugLogger';
import { checkServerFreshStartDirective } from './utils/freshStart';
import './styles/app.css';

declare global {
  interface Window {
    __LIBRARIN_FRESH_START_PENDING__?: boolean;
  }
}

async function bootstrap(): Promise<void> {
  if (typeof window !== 'undefined' && window.__LIBRARIN_FRESH_START_PENDING__) {
    return;
  }

  // In local Vite dev mode (`import.meta.env.DEV`), check if the debug server was
  // launched with Force Fresh Start (catches clients served by an old Service Worker).
  if (import.meta.env.DEV) {
    const wiping = await checkServerFreshStartDirective();
    if (wiping) return;
  }

  // Strip one-time `__fresh` cache-buster query param so the address bar stays clean
  if (typeof window !== 'undefined' && window.location.search.includes('__fresh=')) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('__fresh');
    window.history.replaceState(null, '', cleanUrl.toString());
  }

  // Best-effort request so IndexedDB is less likely to be evicted under storage pressure
  void requestPersistentStorage();

  // Only probes the server if developer logging was explicitly enabled in this session
  void debugLogger.restoreIfPreviouslyEnabled();

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}

void bootstrap();
