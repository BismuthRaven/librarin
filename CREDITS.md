# Credits & Third-Party Notices

This project builds on the following open-source software, models, and open data services.

## Runtime Dependencies

| Project | Version | License | Role | Repository / Reference |
| --- | --- | --- | --- | --- |
| React & React DOM | ^19.1.0 | MIT | UI framework | https://github.com/facebook/react |
| Dexie.js | ^4.4.7 | Apache-2.0 | IndexedDB wrapper for local catalog storage | https://github.com/dexie/Dexie.js |
| ONNX Runtime Web | ^1.31.1 | MIT | In-browser WebAssembly/WebGPU inference for OCR | https://github.com/microsoft/onnxruntime |
| zxing-wasm | ^3.1.8 | MIT | WebAssembly barcode decoding (wraps ZXing-C++, Apache-2.0) | https://github.com/Sec-ant/zxing-wasm |
| ExcelJS | ^4.4.0 | MIT | XLSX workbook generation for catalog exports | https://github.com/exceljs/exceljs |
| JSZip | ^3.10.2 | MIT OR GPL-3.0-or-later | ZIP archive packaging for exports and backups | https://github.com/Stuk/jszip |
| Lucide React | ^0.511.0 | ISC | UI icon set | https://github.com/lucide-icons/lucide |

## OCR Models

| Project | License | Role | Repository / Reference |
| --- | --- | --- | --- |
| PaddleOCR (PP-OCR) | Apache-2.0 | Text detection (`det.onnx`), recognition (`rec.onnx`), and character dictionary (`dict.txt`) | https://github.com/PaddlePaddle/PaddleOCR |

## Build, Dev & Test Tooling

| Project | Version | License | Role | Repository / Reference |
| --- | --- | --- | --- | --- |
| Vite | ^6.3.5 | MIT | Frontend build tool and dev server | https://github.com/vitejs/vite |
| TypeScript | ^5.8.3 | Apache-2.0 | Static type checking | https://github.com/microsoft/TypeScript |
| Vitest | ^3.1.4 | MIT | Unit test runner | https://github.com/vitest-dev/vitest |
| vite-plugin-pwa | ^1.0.0 | MIT | PWA manifest and Workbox service worker generation | https://github.com/vite-pwa/vite-plugin-pwa |
| @vitejs/plugin-react | ^4.5.2 | MIT | Vite React integration | https://github.com/vitejs/vite-plugin-react |
| @vitejs/plugin-basic-ssl | ^2.3.0 | MIT | Self-signed HTTPS for local camera access | https://github.com/vitejs/vite-plugin-basic-ssl |
| fake-indexeddb | ^6.2.9 | Apache-2.0 | In-memory IndexedDB shim for unit tests | https://github.com/dumbmatter/fakeIndexedDB |
| DefinitelyTyped (`@types/react`, `@types/react-dom`) | ^19.1.2 | MIT | TypeScript definitions for React | https://github.com/DefinitelyTyped/DefinitelyTyped |

## Open Data Services (Optional Online Enrichment)

| Service | License / Terms | Role | Reference |
| --- | --- | --- | --- |
| Open Library | Open Data (Internet Archive) | Book metadata lookup by ISBN | https://openlibrary.org/developers/api |
| MusicBrainz | CC0 (core data) | Physical music release lookup by retail barcode | https://musicbrainz.org/doc/MusicBrainz_API |
