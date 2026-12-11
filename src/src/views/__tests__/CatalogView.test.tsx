import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CatalogKind } from '../../types/book';
import { CatalogView } from '../CatalogView';

vi.mock('../../components/BookEditDrawer', () => ({
  BookEditDrawer: ({ mediaType }: { mediaType: CatalogKind }) => (
    <div data-drawer-kind={mediaType} />
  ),
}));

vi.mock('../../components/ExportModal', () => ({
  ExportModal: ({ mediaType }: { mediaType: CatalogKind }) => (
    <div data-export-kind={mediaType} />
  ),
}));

describe('CatalogView media scope', () => {
  it('defaults to Literature and shows the book-only filters', () => {
    const html = renderToStaticMarkup(<CatalogView />);

    expect(html).toMatch(/aria-pressed="true">Literature<\/button>/);
    expect(html).toContain('Add Book Manually');
    expect(html).toContain('Filter by read status');
    expect(html).toContain('Filter by enrichment status');
    expect(html).toContain('data-drawer-kind="books"');
    expect(html).toContain('data-export-kind="books"');
  });

  it('opens directly in Music and passes that scope to the drawer and export surfaces', () => {
    const exportMenuSlot = vi.fn(() => null);
    const html = renderToStaticMarkup(
      <CatalogView initialMediaType="music" exportMenuSlot={exportMenuSlot} />,
    );

    expect(html).toMatch(/aria-pressed="true">Audio<\/button>/);
    expect(html).toContain('Add Release Manually');
    expect(html).toContain('Filter by location');
    expect(html).toContain('Filter by tag');
    expect(html).not.toContain('Filter by read status');
    expect(html).not.toContain('Filter by enrichment status');
    expect(html).toContain('data-drawer-kind="music"');
    expect(html).toContain('data-export-kind="music"');
    expect(exportMenuSlot).toHaveBeenCalledWith({ mediaType: 'music', filteredBooks: [], scope: 'all' });
  });
});