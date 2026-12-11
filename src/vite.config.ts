import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { VitePWA } from 'vite-plugin-pwa';
import { debugLogServerPlugin } from './scripts/debugLogPlugin';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEBUG_LOGS_ENABLED =
  process.env.LIBRARIN_DEBUG_LOGS === '1' ||
  process.env.LIBRARIN_DEBUG_LOGS === 'true';
const DEBUG_FRESH_START =
  process.env.LIBRARIN_DEBUG_FRESH_START === '1' ||
  process.env.LIBRARIN_DEBUG_FRESH_START === 'true';
const DEBUG_LOG_FILE =
  process.env.LIBRARIN_DEBUG_LOG_FILE ||
  path.resolve(__dirname, '..', '.scratch', 'client-debug.log');
const DEBUG_IMAGE_DIR =
  process.env.LIBRARIN_DEBUG_IMAGE_DIR ||
  path.resolve(path.dirname(DEBUG_LOG_FILE), 'debug-images');
const DEV_HTTPS_PFX = process.env.LIBRARIN_DEV_HTTPS_PFX;

function copyFileIfChanged(src: string, dest: string): void {
  if (!fs.existsSync(src)) {
    throw new Error(`Missing static asset at ${src}`);
  }

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const srcStat = fs.statSync(src);
  const needsCopy =
    !fs.existsSync(dest) ||
    fs.statSync(dest).size !== srcStat.size ||
    fs.statSync(dest).mtimeMs < srcStat.mtimeMs;

  if (needsCopy) {
    fs.copyFileSync(src, dest);
  }
}

function copyZXingWasmPlugin(): Plugin {
  return {
    name: 'copy-zxing-wasm',
    buildStart() {
      copyFileIfChanged(
        path.resolve(
          __dirname,
          'node_modules/zxing-wasm/dist/reader/zxing_reader.wasm',
        ),
        path.resolve(__dirname, 'public/wasm/zxing_reader.wasm'),
      );
    },
  };
}

function copyOnnxRuntimeAssetsPlugin(): Plugin {
  return {
    name: 'copy-onnxruntime-assets',
    buildStart() {
      const ocrDir = path.resolve(__dirname, 'public/ocr');
      const ortDist = path.resolve(__dirname, 'node_modules/onnxruntime-web/dist');

      const ortFiles = [
        'ort-wasm-simd-threaded.mjs',
        'ort-wasm-simd-threaded.wasm',
        'ort-wasm-simd-threaded.jsep.mjs',
        'ort-wasm-simd-threaded.jsep.wasm',
      ];
      for (const file of ortFiles) {
        copyFileIfChanged(path.join(ortDist, file), path.join(ocrDir, file));
      }
    },
  };
}

// Strip any hardcoded external CDN strings from onnxruntime-web bundles so
// the static build stays 100% self-hosted (runtime always sets local wasmPaths).
function stripOrtCdnFallbacksPlugin(): Plugin {
  const cdnRegex = /https:\/\/cdn\.jsdelivr\.net\/npm\/onnxruntime-web[^"'`]*/g;
  return {
    name: 'strip-ort-cdn-fallbacks',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type === 'chunk' && chunk.code.includes('cdn.jsdelivr.net')) {
          chunk.code = chunk.code.replace(cdnRegex, '');
        }
      }
    },
  };
}

export default defineConfig({
  base: process.env.VITE_BASE_PATH || './',
  server: {
    host: process.env.LIBRARIN_DEV_LAN_IP || true,
    https: DEV_HTTPS_PFX ? {
      pfx: fs.readFileSync(DEV_HTTPS_PFX),
      passphrase: process.env.LIBRARIN_DEV_HTTPS_PASSWORD,
    } : {},
  },
  plugins: [
    !DEV_HTTPS_PFX && basicSsl(),
    debugLogServerPlugin({
      enabled: DEBUG_LOGS_ENABLED,
      freshStart: DEBUG_FRESH_START,
      logFilePath: DEBUG_LOG_FILE,
      imageDirPath: DEBUG_IMAGE_DIR,
    }),
    copyZXingWasmPlugin(),
    copyOnnxRuntimeAssetsPlugin(),
    stripOrtCdnFallbacksPlugin(),
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['icons/icon-192.png', 'icons/icon-512.png', 'icons/icon.svg'],
      manifest: {
        name: 'Librarin [sic]',
        short_name: 'Librarin',
        description: 'Offline-first camera-assisted personal book cataloging PWA',
        start_url: './',
        scope: './',
        display: 'standalone',
        background_color: '#faf7f2',
        theme_color: '#1f1b18',
        icons: [
          {
            src: 'icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
          {
            src: 'icons/icon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,mjs,css,html,ico,png,svg,wasm,onnx,txt}'],
        maximumFileSizeToCacheInBytes: 35 * 1024 * 1024,
      },
    }),
  ],
});
