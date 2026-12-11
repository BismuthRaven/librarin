import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '..', 'dist');

const REQUIRED_PATHS = [
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'wasm/zxing_reader.wasm',
  'ocr/det.onnx',
  'ocr/rec.onnx',
  'ocr/dict.txt',
  'ocr/ort-wasm-simd-threaded.mjs',
  'ocr/ort-wasm-simd-threaded.wasm',
  'ocr/ort-wasm-simd-threaded.jsep.mjs',
  'ocr/ort-wasm-simd-threaded.jsep.wasm',
];

const DISALLOWED_CDNS = [
  'cdn.jsdelivr.net',
  'unpkg.com',
  'fonts.googleapis.com',
  'cdnjs.cloudflare.com',
  'tessdata.projectnaptha.com',
];

function walkFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

if (!fs.existsSync(distDir)) {
  console.error(`[verify:bundle] Missing build output directory: ${distDir}`);
  process.exit(1);
}

const missing = REQUIRED_PATHS.filter(
  (rel) => !fs.existsSync(path.join(distDir, rel)),
);

if (missing.length > 0) {
  console.error('[verify:bundle] Missing required bundle assets:');
  for (const rel of missing) {
    console.error(`  - ${rel}`);
  }
  process.exit(1);
}

const manifestPath = path.join(distDir, 'manifest.webmanifest');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (!manifest.name || !manifest.short_name || !Array.isArray(manifest.icons) || manifest.icons.length === 0) {
  console.error('[verify:bundle] Invalid manifest.webmanifest: missing name, short_name, or icons.');
  process.exit(1);
}

const textFiles = walkFiles(distDir).filter((file) =>
  /\.(html|js|css|webmanifest)$/i.test(file),
);

const violations = [];
for (const file of textFiles) {
  const content = fs.readFileSync(file, 'utf8');
  for (const host of DISALLOWED_CDNS) {
    if (content.includes(host)) {
      violations.push({
        file: path.relative(distDir, file),
        host,
      });
    }
  }
}

if (violations.length > 0) {
  console.error('[verify:bundle] Disallowed external CDN URLs found in dist/:');
  for (const v of violations) {
    console.error(`  - ${v.file}: ${v.host}`);
  }
  process.exit(1);
}

console.log(
  `[verify:bundle] OK — ${REQUIRED_PATHS.length} required offline assets present, 0 disallowed CDN references across ${textFiles.length} files.`,
);
