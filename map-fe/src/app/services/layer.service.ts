import { Injectable } from '@angular/core';
import maplibregl, { type Map, type LayerSpecification } from 'maplibre-gl';
import type { FeatureCollection } from 'geojson';
import type { BasemapConfig } from '../config/basemaps.config';

const MARTIN = '/tiles';

export type CensusMetric = 'density' | 'ownership' | 'mould';

const CENSUS_PAINT: Record<CensusMetric, maplibregl.FillLayerSpecification['paint']> = {
  density: {
    'fill-color': [
      'step', ['coalesce', ['get', 'var_4_24'], 0],
      '#f0f9ff', 1, '#bae6fd', 10, '#7dd3fc', 50, '#38bdf8',
      100, '#0ea5e9', 250, '#0284c7', 500, '#0369a1', 1000, '#075985',
    ],
    'fill-opacity': 0.7,
  },
  ownership: {
    'fill-color': [
      'step', ['coalesce', ['get', 'var_2_3'], 0],
      '#fef9c3', 50, '#fde68a', 60, '#fbbf24', 70, '#f59e0b',
      75, '#84cc16', 80, '#22c55e', 85, '#16a34a', 90, '#15803d',
    ],
    'fill-opacity': 0.7,
  },
  mould: {
    'fill-color': [
      'step', ['coalesce', ['get', 'var_3_2'], 0],
      '#f0fdf4', 10, '#bbf7d0', 20, '#86efac', 30, '#4ade80',
      40, '#f97316', 50, '#ef4444', 60, '#b91c1c',
    ],
    'fill-opacity': 0.7,
  },
};

const TERRAIN_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';

const SKY_3D: maplibregl.SkySpecification = {
  'sky-color': '#1a365d',
  'sky-horizon-blend': 0.5,
  'horizon-color': '#6ba3d6',
  'horizon-fog-blend': 0.5,
  'fog-color': '#0d111e',
  'fog-ground-blend': 0.5,
};

const SKY_OFF: maplibregl.SkySpecification = {
  'sky-color': 'transparent',
  'horizon-color': 'transparent',
  'fog-color': 'transparent',
  'fog-ground-blend': 1,
  'atmosphere-blend': 0,
};

/**
 * Canonical layer z-order.
 *
 * All draped 2D layers (raster, fill, line) are grouped consecutively BEFORE
 * any 3D extrusion, circle, or symbol layers so MapLibre's 3D terrain
 * RenderToTexture collapses them into a single RTT stack instead of
 * allocating multiple 1024x1024 framebuffer stacks per tile.
 */
const LAYER_ORDER: readonly string[] = [
  // --- Single draped 2D RTT stack ---
  'raster-basemap',
  'census-fill',
  'census-outline',
  'meshblocks-fill',
  'meshblocks-outline',
  'suburbs-fill',
  'suburbs-outline',
  'flood-fill',
  'flood-outline',
  'ta-boundaries',
  'contours-index',
  'contours-minor',
  'parcels-fill',
  'parcels-outline',
  'buildings-fill',
  'buildings-outline',
  'parcels-hit',
  'parcels-hit-outline',
  'subject-property-fill',
  'subject-property-outline',
  'zone-fill',
  'zone-outline',
  // --- Non-draped 3D / overlay / label layers ---
  'buildings-extrusion',
  'zone-vertices',
  'ta-labels',
  'suburbs-label',
  'contours-label',
  'census-labels',
];

const LAYER_VISIBILITY_MAP: Record<string, string[]> = {
  meshblocks: ['meshblocks-fill', 'meshblocks-outline'],
  'ta-boundaries': ['ta-boundaries', 'ta-labels'],
  contours: ['contours-index', 'contours-minor', 'contours-label'],
  suburbs: ['suburbs-fill', 'suburbs-outline', 'suburbs-label'],
  parcels: ['parcels-fill', 'parcels-outline'],
  buildings: ['buildings-fill', 'buildings-outline', 'buildings-extrusion'],
  flood: ['flood-fill', 'flood-outline'],
  census: ['census-fill', 'census-outline', 'census-labels'],
};

@Injectable({ providedIn: 'root' })
export class LayerService {
  private currentCensusMetric: CensusMetric = 'density';

  addSourcesAndLayers(
    map: Map,
    basemap: BasemapConfig,
    subjectData: FeatureCollection,
    zoneData: FeatureCollection,
    selectedParcelId: string | number | null,
    censusMetric: CensusMetric = 'density',
  ): void {
    this.currentCensusMetric = censusMetric;

    if (basemap.type === 'raster') {
      map.addSource('raster-basemap', {
        type: 'raster',
        tiles: [basemap.tileUrl!],
        tileSize: 256,
        attribution: basemap.attribution ?? '',
      });
      this.insertLayerOrdered(map, { id: 'raster-basemap', type: 'raster', source: 'raster-basemap' });
    }

    // Core always-available sources (toggleable overlay sources are added lazily on first enable).
    map.addSource('parcels', { type: 'vector', url: `${MARTIN}/nz_parcels` });
    map.addSource('subject-property', { type: 'geojson', data: subjectData });
    map.addSource('zone-draw', { type: 'geojson', data: zoneData });

    // Always-on hit layer for z14+: transparent until hover/selected state is applied.
    // Starting at z14 avoids fetching dense live PostGIS parcel tiles at z12-13 when Parcels is off.
    this.insertLayerOrdered(map, {
      id: 'parcels-hit', type: 'fill', source: 'parcels',
      'source-layer': 'nz_parcels', minzoom: 14,
      paint: {
        'fill-color': '#00d4aa',
        'fill-opacity': [
          'case',
          ['boolean', ['feature-state', 'selected'], false], 0.4,
          ['boolean', ['feature-state', 'hover'], false], 0.25,
          0,
        ],
      },
    });
    this.insertLayerOrdered(map, {
      id: 'parcels-hit-outline', type: 'line', source: 'parcels',
      'source-layer': 'nz_parcels', minzoom: 14,
      paint: {
        'line-color': '#00d4aa',
        'line-width': 2.5,
        'line-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 1, 0],
      },
    });

    this.insertLayerOrdered(map, {
      id: 'subject-property-fill', type: 'fill', source: 'subject-property',
      paint: { 'fill-color': '#00d4aa', 'fill-opacity': 0.35 },
    });
    this.insertLayerOrdered(map, {
      id: 'subject-property-outline', type: 'line', source: 'subject-property',
      paint: { 'line-color': '#00d4aa', 'line-width': 2.5 },
    });

    this.insertLayerOrdered(map, {
      id: 'zone-fill', type: 'fill', source: 'zone-draw',
      filter: ['==', ['get', 'role'], 'fill'],
      paint: { 'fill-color': '#00d4aa', 'fill-opacity': 0.1 },
    });
    this.insertLayerOrdered(map, {
      id: 'zone-outline', type: 'line', source: 'zone-draw',
      filter: ['==', ['get', 'role'], 'outline'],
      paint: {
        'line-color': '#00d4aa',
        'line-width': 2,
        'line-dasharray': [4, 3],
      },
    });
    this.insertLayerOrdered(map, {
      id: 'zone-vertices', type: 'circle', source: 'zone-draw',
      filter: ['==', ['get', 'role'], 'vertex'],
      paint: {
        'circle-radius': 5,
        'circle-color': '#00d4aa',
        'circle-stroke-width': 2,
        'circle-stroke-color': '#fff',
      },
    });

    if (selectedParcelId != null) {
      map.setFeatureState(
        { source: 'parcels', sourceLayer: 'nz_parcels', id: selectedParcelId },
        { selected: true },
      );
    }
  }

  updateCensusMetric(map: Map, metric: CensusMetric): void {
    this.currentCensusMetric = metric;
    if (!map.getLayer('census-fill')) return;
    const paint = CENSUS_PAINT[metric];
    map.setPaintProperty('census-fill', 'fill-color', paint!['fill-color']);
  }

  applyVisibility(map: Map, visibility: Record<string, boolean>, is3D = false): void {
    for (const [groupId, layers] of Object.entries(LAYER_VISIBILITY_MAP)) {
      const groupOn = visibility[groupId] ?? false;
      if (groupOn) {
        this.ensureGroupRegistered(map, groupId);
      }
      layers.forEach((l) => {
        let show = groupOn;
        if (l === 'buildings-extrusion') show = groupOn && is3D;
        if ((l === 'buildings-fill' || l === 'buildings-outline') && is3D) show = false;
        if (map.getLayer(l)) map.setLayoutProperty(l, 'visibility', show ? 'visible' : 'none');
      });
    }
  }

  enableTerrain(map: Map, exaggeration = 1.5): void {
    // Lazily register DEM source only while 3D terrain is active.
    // Capped at z13 (~10-20m relief resolution) to cut DEM tile count and RAM by 16x at street zoom.
    if (!map.getSource('terrain-dem')) {
      map.addSource('terrain-dem', {
        type: 'raster-dem',
        tiles: [TERRAIN_TILES],
        encoding: 'terrarium',
        tileSize: 256,
        maxzoom: 13,
        attribution: 'Terrain © Mapzen / AWS',
      });
    }
    map.setTerrain({ source: 'terrain-dem', exaggeration });
    map.setSky(SKY_3D);
  }

  disableTerrain(map: Map): void {
    map.setTerrain(null as unknown as maplibregl.TerrainSpecification);
    map.setSky(SKY_OFF);
    // Remove the DEM source so cached DEM tiles are purged from main thread, worker, and GPU immediately.
    if (map.getSource('terrain-dem')) {
      map.removeSource('terrain-dem');
    }
  }

  private ensureGroupRegistered(map: Map, groupId: string): void {
    switch (groupId) {
      case 'meshblocks':
        if (!map.getSource('meshblocks')) {
          map.addSource('meshblocks', { type: 'vector', url: `${MARTIN}/nz-meshblocks` });
        }
        if (!map.getLayer('meshblocks-fill')) {
          this.insertLayerOrdered(map, {
            id: 'meshblocks-fill', type: 'fill', source: 'meshblocks',
            'source-layer': 'nz_meshblocks', minzoom: 6, maxzoom: 14,
            paint: { 'fill-color': '#4a90d9', 'fill-opacity': 0.08 },
          });
          this.insertLayerOrdered(map, {
            id: 'meshblocks-outline', type: 'line', source: 'meshblocks',
            'source-layer': 'nz_meshblocks', minzoom: 6, maxzoom: 14,
            paint: { 'line-color': '#4a90d9', 'line-width': 0.5, 'line-opacity': 0.4 },
          });
        }
        break;

      case 'ta-boundaries':
        if (!map.getSource('territorial-authorities')) {
          map.addSource('territorial-authorities', { type: 'vector', url: `${MARTIN}/nz_territorial_authorities` });
        }
        if (!map.getSource('ta-labels')) {
          map.addSource('ta-labels', { type: 'vector', url: `${MARTIN}/nz_ta_labels` });
        }
        if (!map.getLayer('ta-boundaries')) {
          this.insertLayerOrdered(map, {
            id: 'ta-boundaries', type: 'line', source: 'territorial-authorities',
            'source-layer': 'nz_territorial_authorities', minzoom: 4, maxzoom: 12,
            paint: { 'line-color': '#e8c547', 'line-width': 1.5, 'line-opacity': 0.8 },
          });
          this.insertLayerOrdered(map, {
            id: 'ta-labels', type: 'symbol', source: 'ta-labels',
            'source-layer': 'nz_ta_labels', minzoom: 5, maxzoom: 12,
            layout: {
              'text-field': ['coalesce', ['get', 'ta_name'], ['get', 'ta2023_v1_00_name'], ['get', 'ta2019_v1_00_name'], ''],
              'text-size': 13,
              'text-font': ['Open Sans Semibold', 'Open Sans Regular', 'Arial Unicode MS Regular'],
              'text-max-width': 10,
              'text-letter-spacing': 0.04,
              'text-allow-overlap': false,
              'text-ignore-placement': false,
              'symbol-placement': 'point',
            },
            paint: {
              'text-color': '#ffffff',
              'text-halo-color': 'rgba(0, 0, 0, 0.75)',
              'text-halo-width': 1.5,
              'text-halo-blur': 0.5,
            },
          });
        }
        break;

      case 'contours':
        if (!map.getSource('contours')) {
          map.addSource('contours', { type: 'vector', url: `${MARTIN}/nz-contours` });
        }
        if (!map.getLayer('contours-index')) {
          this.insertLayerOrdered(map, {
            id: 'contours-index', type: 'line', source: 'contours',
            'source-layer': 'nz_contours', minzoom: 10,
            filter: ['==', ['%', ['to-number', ['get', 'elevation']], 100], 0],
            paint: {
              'line-color': '#d4783c',
              'line-width': ['interpolate', ['linear'], ['zoom'], 10, 1.0, 14, 1.8],
              'line-opacity': 0.9,
            },
          });
          this.insertLayerOrdered(map, {
            id: 'contours-minor', type: 'line', source: 'contours',
            'source-layer': 'nz_contours', minzoom: 11,
            filter: ['!=', ['%', ['to-number', ['get', 'elevation']], 100], 0],
            paint: {
              'line-color': '#c47840',
              'line-width': 0.7,
              'line-opacity': 0.65,
            },
          });
          this.insertLayerOrdered(map, {
            id: 'contours-label', type: 'symbol', source: 'contours',
            'source-layer': 'nz_contours', minzoom: 12,
            filter: ['==', ['%', ['to-number', ['get', 'elevation']], 100], 0],
            layout: {
              'text-field': ['concat', ['to-string', ['get', 'elevation']], 'm'],
              'text-size': 10,
              'text-font': ['Open Sans Semibold', 'Open Sans Regular', 'Arial Unicode MS Regular'],
              'symbol-placement': 'line',
              'text-max-angle': 30,
              'text-allow-overlap': false,
            },
            paint: {
              'text-color': '#d4783c',
              'text-halo-color': 'rgba(255,255,255,0.85)',
              'text-halo-width': 1.5,
            },
          });
        }
        break;

      case 'suburbs':
        if (!map.getSource('suburbs')) {
          map.addSource('suburbs', { type: 'vector', url: `${MARTIN}/nz-suburbs` });
        }
        if (!map.getLayer('suburbs-fill')) {
          this.insertLayerOrdered(map, {
            id: 'suburbs-fill', type: 'fill', source: 'suburbs',
            'source-layer': 'nz_suburbs', minzoom: 7, maxzoom: 14,
            paint: { 'fill-color': '#a78bfa', 'fill-opacity': 0.08 },
          });
          this.insertLayerOrdered(map, {
            id: 'suburbs-outline', type: 'line', source: 'suburbs',
            'source-layer': 'nz_suburbs', minzoom: 7, maxzoom: 14,
            paint: { 'line-color': '#a78bfa', 'line-width': 0.8, 'line-opacity': 0.5 },
          });
          this.insertLayerOrdered(map, {
            id: 'suburbs-label', type: 'symbol', source: 'suburbs',
            'source-layer': 'nz_suburbs', minzoom: 10, maxzoom: 14,
            layout: {
              'text-field': ['get', 'name'],
              'text-size': 11,
              'text-font': ['Open Sans Semibold', 'Open Sans Regular', 'Arial Unicode MS Regular'],
              'text-max-width': 8,
              'text-allow-overlap': false,
            },
            paint: {
              'text-color': '#c4b5fd',
              'text-halo-color': 'rgba(0,0,0,0.65)',
              'text-halo-width': 1.2,
            },
          });
        }
        break;

      case 'parcels':
        if (!map.getLayer('parcels-fill')) {
          this.insertLayerOrdered(map, {
            id: 'parcels-fill', type: 'fill', source: 'parcels',
            'source-layer': 'nz_parcels', minzoom: 12,
            paint: { 'fill-color': '#6eb5ff', 'fill-opacity': 0.15 },
          });
          this.insertLayerOrdered(map, {
            id: 'parcels-outline', type: 'line', source: 'parcels',
            'source-layer': 'nz_parcels', minzoom: 12,
            paint: { 'line-color': '#6eb5ff', 'line-width': 0.8 },
          });
        }
        break;

      case 'buildings':
        if (!map.getSource('buildings')) {
          map.addSource('buildings', { type: 'vector', url: `${MARTIN}/nz-buildings` });
        }
        if (!map.getLayer('buildings-fill')) {
          this.insertLayerOrdered(map, {
            id: 'buildings-fill', type: 'fill', source: 'buildings',
            'source-layer': 'nz_buildings', minzoom: 14,
            paint: { 'fill-color': '#f2b27a', 'fill-opacity': 0.45 },
          });
          this.insertLayerOrdered(map, {
            id: 'buildings-outline', type: 'line', source: 'buildings',
            'source-layer': 'nz_buildings', minzoom: 14,
            paint: { 'line-color': '#e08a3c', 'line-width': 0.6 },
          });
          // Opacity 1.0 uses MapLibre's single-pass extrusion path instead of two-pass depth+stencil.
          this.insertLayerOrdered(map, {
            id: 'buildings-extrusion', type: 'fill-extrusion', source: 'buildings',
            'source-layer': 'nz_buildings', minzoom: 14,
            layout: { visibility: 'none' },
            paint: {
              'fill-extrusion-color': [
                'interpolate', ['linear'],
                ['coalesce', ['get', 'height_m'], ['+', 4, ['%', ['to-number', ['get', 'building_id']], 13]]],
                4,   '#c8793e',
                20,  '#d9924f',
                60,  '#e8a870',
                150, '#f2c49a',
                330, '#fff0e0',
              ],
              'fill-extrusion-height': [
                'coalesce',
                ['get', 'height_m'],
                ['+', 4, ['%', ['to-number', ['get', 'building_id']], 13]],
              ],
              'fill-extrusion-base': 0,
              'fill-extrusion-opacity': 1,
            },
          });
        }
        break;

      case 'flood':
        if (!map.getSource('flood')) {
          map.addSource('flood', { type: 'vector', url: `${MARTIN}/auckland_flood` });
        }
        if (!map.getLayer('flood-fill')) {
          this.insertLayerOrdered(map, {
            id: 'flood-fill', type: 'fill', source: 'flood',
            'source-layer': 'auckland_flood', minzoom: 10,
            paint: {
              'fill-color': [
                'step', ['coalesce', ['get', 'rainfall_event'], 0],
                '#93c5fd',
                10,  '#60a5fa',
                50,  '#3b82f6',
                100, '#1d4ed8',
                500, '#1e3a8a',
              ],
              'fill-opacity': 0.45,
            },
          });
          this.insertLayerOrdered(map, {
            id: 'flood-outline', type: 'line', source: 'flood',
            'source-layer': 'auckland_flood', minzoom: 10,
            paint: { 'line-color': '#3b82f6', 'line-width': 0.5, 'line-opacity': 0.6 },
          });
        }
        break;

      case 'census':
        if (!map.getSource('sa2-census')) {
          map.addSource('sa2-census', { type: 'vector', url: `${MARTIN}/nz_sa2_census` });
        }
        if (!map.getLayer('census-fill')) {
          this.insertLayerOrdered(map, {
            id: 'census-fill', type: 'fill', source: 'sa2-census',
            'source-layer': 'nz_sa2_census', minzoom: 4,
            paint: CENSUS_PAINT[this.currentCensusMetric],
          });
          this.insertLayerOrdered(map, {
            id: 'census-outline', type: 'line', source: 'sa2-census',
            'source-layer': 'nz_sa2_census', minzoom: 4,
            paint: { 'line-color': 'rgba(255,255,255,0.15)', 'line-width': 0.5 },
          });
          this.insertLayerOrdered(map, {
            id: 'census-labels', type: 'symbol', source: 'sa2-census',
            'source-layer': 'nz_sa2_census', minzoom: 9,
            layout: {
              'text-field': ['get', 'sa22023_v1_00_name'],
              'text-size': 11,
              'text-font': ['Open Sans Semibold', 'Open Sans Regular', 'Arial Unicode MS Regular'],
              'text-max-width': 8,
            },
            paint: {
              'text-color': '#fff',
              'text-halo-color': 'rgba(0,0,0,0.6)',
              'text-halo-width': 1.2,
            },
          });
        }
        break;
    }
  }

  private insertLayerOrdered(map: Map, layer: LayerSpecification): void {
    const idx = LAYER_ORDER.indexOf(layer.id);
    if (idx !== -1) {
      for (let i = idx + 1; i < LAYER_ORDER.length; i++) {
        const nextId = LAYER_ORDER[i];
        if (map.getLayer(nextId)) {
          map.addLayer(layer, nextId);
          return;
        }
      }
    }
    map.addLayer(layer);
  }
}
