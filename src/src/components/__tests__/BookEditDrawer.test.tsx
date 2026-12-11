import 'fake-indexeddb/auto';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BookEditDrawer, type BookEditDrawerProps } from '../BookEditDrawer';

function renderDrawer(overrides: Partial<BookEditDrawerProps> = {}) {
  return renderToStaticMarkup(
    <BookEditDrawer bookId="new" onClose={vi.fn()} onSaved={vi.fn()} {...overrides} />,
  );
}

describe('BookEditDrawer manual entry', () => {
  it('shows Music fields, artwork and opt-in lookup without book controls', () => {
    const html = renderDrawer({ mediaType: 'music' });
    for (const label of ['Add Audio Manually', 'Artist Credit', 'Release Date', 'Artwork', 'Only the barcode is sent to MusicBrainz.']) {
      expect(html).toContain(label);
    }
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Look Up on MusicBrainz/);
    for (const label of ['Bibliographic', 'Authors', 'ISBN', 'Re-enrich', 'OCR']) {
      expect(html).not.toContain(label);
    }
  });

  it('defaults to the legacy Books form', () => {
    const html = renderDrawer();
    expect(html).toContain('Add Book Manually');
    expect(html).toContain('ISBN-13');
    expect(html).not.toContain('MusicBrainz');
  });
});