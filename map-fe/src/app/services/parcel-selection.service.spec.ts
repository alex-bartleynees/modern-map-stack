import { vi } from 'vitest';
import type { Map, MapGeoJSONFeature, LngLat } from 'maplibre-gl';
import { ParcelSelectionService } from './parcel-selection.service';

let lastPopupHtml = '';

vi.mock('maplibre-gl', () => {
  class MockPopup {
    setLngLat = vi.fn(() => this);
    setHTML = vi.fn((html: string) => {
      lastPopupHtml = html;
      return this;
    });
    addTo = vi.fn(() => this);
    on = vi.fn(() => this);
    remove = vi.fn();
  }
  return {
    default: { Popup: MockPopup },
  };
});

describe('ParcelSelectionService', () => {
  it('shows loading spinner initially and "No title record found" when enriched with null', () => {
    const service = new ParcelSelectionService();
    const map = { setFeatureState: vi.fn() } as unknown as Map;
    const feature = {
      id: 42,
      properties: { appellation: 'Lot 1 DP 12345', calc_area: 650, titles: '' },
    } as unknown as MapGeoJSONFeature;

    service.select(map, feature, { lng: 174.76, lat: -36.85 } as LngLat, vi.fn());
    expect(lastPopupHtml).toContain('Loading title details');

    service.enrich(null, ['12 Queen Street']);
    expect(lastPopupHtml).not.toContain('Loading title details');
    expect(lastPopupHtml).toContain('No title record found');
    expect(lastPopupHtml).toContain('12 Queen Street');
  });

  it('renders title register details when enriched with a title record', () => {
    const service = new ParcelSelectionService();
    const map = { setFeatureState: vi.fn() } as unknown as Map;
    const feature = {
      id: 99,
      properties: { appellation: 'Lot 2 DP 54321', calc_area: 500, titles: 'NA123/45' },
    } as unknown as MapGeoJSONFeature;

    service.select(map, feature, { lng: 174.76, lat: -36.85 } as LngLat, vi.fn());
    service.enrich({ type: 'Freehold', status: 'LIVE', number_owners: 2 }, []);
    expect(lastPopupHtml).toContain('Title Register');
    expect(lastPopupHtml).toContain('Freehold');
  });
});
