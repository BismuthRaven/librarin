import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../types/settings';
import { ScanSessionSetup, type ScanSessionSetupProps } from '../ScanSessionSetup';

function renderSetup(overrides: Partial<ScanSessionSetupProps> = {}) {
  return renderToStaticMarkup(
    <ScanSessionSetup
      settings={DEFAULT_SETTINGS}
      booksSavedInSession={0}
      mediaType="books"
      onMediaTypeChange={vi.fn()}
      isStarting={false}
      onUpdateSettings={vi.fn()}
      onUpdateScanFlow={vi.fn()}
      onStartSession={vi.fn()}
      {...overrides}
    />,
  );
}

describe('scan setup media selection', () => {
  it('starts with Literature selected and both start buttons enabled', () => {
    const html = renderSetup();
    expect(html).toMatch(/aria-pressed="true"[^>]*>Literature<\/button>/);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Audio<\/button>/);
    expect(html.match(/class="btn-go-session(?: btn-go-session--wide)?"[^>]*disabled/g)).toBeNull();
  });

  it('allows starting Music and shows its fixed manual-review flow', () => {
    const html = renderSetup({ mediaType: 'music' });
    expect(html).toMatch(/aria-pressed="true"[^>]*>Audio<\/button>/);
    expect(html).toContain('Barcode (optional) → Front artwork → Manual review');
    expect(html).not.toContain('setup-auto-advance');
    expect(html.match(/class="btn-go-session(?: btn-go-session--wide)?"[^>]*disabled/g)).toBeNull();
  });

  it('locks the selector and start buttons while a session starts', () => {
    const html = renderSetup({ isStarting: true });
    expect(html).toMatch(/aria-pressed="true" disabled="">Literature<\/button>/);
    expect(html).toMatch(/aria-pressed="false" disabled="">Audio<\/button>/);
    expect(html.match(/class="btn-go-session(?: btn-go-session--wide)?"[^>]*disabled/g)).toHaveLength(2);
  });
});
