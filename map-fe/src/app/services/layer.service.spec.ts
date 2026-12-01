import { vi } from 'vitest';
import type { Map, LayerSpecification } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import { LayerService } from './layer.service';
import { BASEMAPS } from '../config/basemaps.config';

const EMPTY_FC: FeatureCollection = { type: 'FeatureCollection', features: [] };

function createMockMap() {
  const sources = new Set<string>();
  const layers: LayerSpecification[] = [];
  const layoutProps: Record<string, Record<string, unknown>> = {};

  const map = {
    addSource: vi.fn((id: string) => {
      sources.add(id);
    }),
    getSource: vi.fn((id: string) => (sources.has(id) ? { id } : undefined)),
    removeSource: vi.fn((id: string) => {
      sources.delete(id);
    }),
    addLayer: vi.fn((layer: LayerSpecification, beforeId?: string) => {
      if (beforeId) {
        const idx = layers.findIndex((l) => l.id === beforeId);
        if (idx !== -1) {
          layers.splice(idx, 0, layer);
          return;
        }
      }
      layers.push(layer);
    }),
    getLayer: vi.fn((id: string) => layers.find((l) => l.id === id)),
    setLayoutProperty: vi.fn((id: string, name: string, value: unknown) => {
      layoutProps[id] ||= {};
      layoutProps[id][name] = value;
    }),
    setPaintProperty: vi.fn(),
    setFeatureState: vi.fn(),
    setTerrain: vi.fn(),
    setSky: vi.fn(),
  };

  return { map: map as unknown as Map, mock: map, sources, layers, layoutProps };
}

describe('LayerService', () => {
  it('lazily registers toggleable sources only when enabled', () => {
    const service = new LayerService();
    const { map, sources } = createMockMap();

    service.addSourcesAndLayers(map, BASEMAPS[0], EMPTY_FC, EMPTY_FC, null);

    expect(sources.has('parcels')).toBe(true);
    expect(sources.has('subject-property')).toBe(true);
    expect(sources.has('zone-draw')).toBe(true);
    expect(sources.has('terrain-dem')).toBe(false);
    expect(sources.has('buildings')).toBe(false);
    expect(sources.has('contours')).toBe(false);
    expect(sources.has('meshblocks')).toBe(false);

    service.applyVisibility(map, { buildings: true }, true);
    expect(sources.has('buildings')).toBe(true);
    expect(sources.has('contours')).toBe(false);
  });

  it('keeps all draped 2D layers before 3D extrusion, circle, and symbol layers (1 RTT stack)', () => {
    const service = new LayerService();
    const { map, layers } = createMockMap();

    service.addSourcesAndLayers(map, BASEMAPS[0], EMPTY_FC, EMPTY_FC, null);
    service.applyVisibility(
      map,
      {
        buildings: true,
        contours: true,
        'ta-boundaries': true,
        suburbs: true,
        parcels: true,
        flood: true,
        census: true,
        meshblocks: true,
      },
      true,
    );

    const drapedTypes = new Set(['raster', 'fill', 'line']);
    let seenNonDraped = false;
    for (const layer of layers) {
      if (drapedTypes.has(layer.type)) {
        expect(seenNonDraped).toBe(false);
      } else {
        seenNonDraped = true;
      }
    }
  });

  it('adds terrain-dem lazily on enableTerrain and removes it on disableTerrain', () => {
    const service = new LayerService();
    const { map, mock, sources } = createMockMap();

    service.enableTerrain(map);
    expect(sources.has('terrain-dem')).toBe(true);
    expect(mock.setTerrain).toHaveBeenCalledWith({ source: 'terrain-dem', exaggeration: 1.5 });
    expect(mock.setSky).toHaveBeenCalledTimes(1);

    service.disableTerrain(map);
    expect(mock.setTerrain).toHaveBeenLastCalledWith(null);
    expect(sources.has('terrain-dem')).toBe(false);
  });
});
