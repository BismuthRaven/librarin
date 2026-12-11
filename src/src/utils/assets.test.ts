import { describe, it, expect, vi, afterEach } from 'vitest';
import { assetUrl } from './assets';

describe('assetUrl', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('resolves relative paths with default BASE_URL', () => {
    vi.stubEnv('BASE_URL', '/');
    expect(assetUrl('icons/icon-192.png')).toBe('/icons/icon-192.png');
    expect(assetUrl('/wasm/zxing.wasm')).toBe('/wasm/zxing.wasm');
  });

  it('resolves relative paths under a subpath BASE_URL', () => {
    vi.stubEnv('BASE_URL', '/librarin/');
    expect(assetUrl('tessdata/eng.traineddata.gz')).toBe(
      '/librarin/tessdata/eng.traineddata.gz',
    );
  });

  it('handles BASE_URL without trailing slash or relative ./', () => {
    vi.stubEnv('BASE_URL', '/librarin');
    expect(assetUrl('icons/icon.svg')).toBe('/librarin/icons/icon.svg');

    vi.stubEnv('BASE_URL', './');
    expect(assetUrl('icons/icon.svg')).toBe('./icons/icon.svg');
  });
});
