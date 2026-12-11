# Librarin [sic]

Offline-first PWA for cataloging books and physical music (vinyl, cassette, CD) in the browser.

## Features

- **Barcode scanning:** Camera-based ISBN, UPC, and EAN decoding (`zxing-wasm`).
- **On-device OCR:** Local book title/copyright-page recognition (`onnxruntime-web` + PaddleOCR).
- **Local storage:** Offline-first IndexedDB catalog (`dexie`) with JSON/ZIP backup and restore.
- **Optional enrichment:** Deferred book lookup (Open Library, Google Books) and barcode lookup for music (MusicBrainz).
- **Exports:** XLSX, Calibre CSV (books), and ZIP archives with captured photos.
- **Self-contained PWA:** Installable on desktop and mobile; works offline after initial load.

## Commands

Run from `src/`:

```powershell
npm install              # install dependencies
npm run dev              # start HTTPS dev server (https://localhost:5173)
npm run typecheck        # run TypeScript type checking
npm test                 # run unit tests (Vitest)
npm run build            # typecheck + production build to src/dist/
npm run verify:bundle    # verify static bundle assets and zero external CDNs
npm run preview          # preview production build locally
```

From the repo root on Windows (interactive Standard / Debug logging prompt):

```powershell
.\run-server.ps1
```

## Custom metadata API (optional, not part of this repo)

Some enrichment features can't run from a static PWA (cross-origin requests
the browser blocks, logic that isn't distributed with the app). Those live in
a separate metadata API server that is *not* part of this open-source
repository.

- The app works fully without it; the provider is opt-in via
  **Settings → Enrichment Providers** (Custom API URL + Custom API Key).
- The client is deliberately provider-agnostic. It calls
  `GET {url}/v1/metadata?isbn={isbn}` with an `X-Librarin-Key` header and
  expects `{ rating?, ratingCount?, url?, sourceId? }`. Any server that
  implements that contract works — point the app at your own.
- Upstream data sources are the operator's responsibility. The reference
  server ships with an empty provider registry so you can plug in whatever
  source you are licensed or permitted to use.

## Notes

- **HTTPS required:** Browsers require HTTPS (or `localhost`) for camera access and Service Worker registration.
- **Deployment:** Static output in `src/dist/` can be served by any static host (see `deploy/` for nginx/Caddy examples and `.github/workflows/deploy-pages.yml` for GitHub Pages).
- **Credits:** See [CREDITS.md](CREDITS.md) for third-party open-source attributions.
