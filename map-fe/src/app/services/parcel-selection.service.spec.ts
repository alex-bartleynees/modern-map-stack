import { ParcelSelectionService } from './parcel-selection.service';

describe('ParcelSelectionService', () => {
  const parcel = { appellation: 'Lot 1', titles: '' };
  let service: ParcelSelectionService;

  beforeEach(() => {
    service = new ParcelSelectionService();
  });

  const buildHtml = (title: Record<string, unknown> | null | undefined) =>
    (
      service as unknown as {
        buildHtml(
          parcel: Record<string, unknown>,
          title: Record<string, unknown> | null | undefined,
          addresses: string[],
        ): string;
      }
    ).buildHtml(parcel, title, []);

  it('shows loading while title details are pending', () => {
    expect(buildHtml(undefined)).toContain('Loading title details…');
  });

  it('stops loading when no title record exists', () => {
    const html = buildHtml(null);

    expect(html).toContain('No title record found');
    expect(html).not.toContain('Loading title details…');
  });
});
