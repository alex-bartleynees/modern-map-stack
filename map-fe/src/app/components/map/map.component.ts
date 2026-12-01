import {
  Component,
  OnDestroy,
  signal,
  viewChild,
  ElementRef,
  afterNextRender,
  inject,
  ChangeDetectionStrategy,
} from '@angular/core';
import maplibregl, { Map, MapLayerMouseEvent, MapMouseEvent } from 'maplibre-gl';
import { Subscription, forkJoin, of } from 'rxjs';
import type { FeatureCollection, Feature } from 'geojson';
import { LayerControlComponent } from '../layer-control/layer-control.component';
import { FeaturePanelComponent } from '../feature-panel/feature-panel.component';
import { StackInfoComponent } from '../stack-info/stack-info.component';
import { GeocoderComponent, type GeocoderResult } from '../geocoder/geocoder.component';
import { ZonePanelComponent } from '../zone-panel/zone-panel.component';
import { MapService } from '../../services/map.service';
import { FeaturesService } from '../../services/features.service';
import { LayerService, type CensusMetric } from '../../services/layer.service';
import { ParcelSelectionService } from '../../services/parcel-selection.service';
import { ZoneDrawingService } from '../../services/zone-drawing.service';
import { BASEMAPS, RASTER_BASE_STYLE } from '../../config/basemaps.config';
import type { SelectedFeature } from '../../models/layer.model';

const NZ_BOUNDS: maplibregl.LngLatBoundsLike = [165, -47, 178, -34];
const CLICKABLE_LAYERS = [
  'buildings-extrusion',
  'buildings-fill',
  'parcels-hit',
  'parcels-fill',
  'flood-fill',
  'meshblocks-fill',
  'ta-boundaries',
];

@Component({
  selector: 'app-map',
  standalone: true,
  imports: [LayerControlComponent, FeaturePanelComponent, StackInfoComponent, GeocoderComponent, ZonePanelComponent],
  templateUrl: './map.component.html',
  styleUrl: './map.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MapComponent implements OnDestroy {
  private mapService = inject(MapService);
  private featuresService = inject(FeaturesService);
  private layerService = inject(LayerService);
  private parcelSelection = inject(ParcelSelectionService);
  private zone = inject(ZoneDrawingService);

  mapContainer = viewChild.required<ElementRef<HTMLDivElement>>('mapEl');

  selectedFeature = signal<SelectedFeature | null>(null);
  activeBasemap = signal<string>('linz');
  subjectPropertyId = signal<string | number | null>(null);
  layerVisibility = signal<Record<string, boolean>>({
    meshblocks: false,
    'ta-boundaries': false,
    contours: false,
    suburbs: false,
    parcels: false,
    buildings: false,
    flood: false,
    census: false,
  });

  censusMetric = signal<CensusMetric>('density');

  is3DMode = signal(false);

  readonly basemaps = BASEMAPS;
  readonly zoneIsDrawing = this.zone.isDrawing;
  readonly zoneActive = this.zone.zoneActive;
  readonly zoneParcels = this.zone.zoneParcels;

  private map: Map | null = null;
  private interactionsReady = false;
  private geocoderMarker: maplibregl.Marker | null = null;
  private subjectData: FeatureCollection = { type: 'FeatureCollection', features: [] };
  private clickTimer: ReturnType<typeof setTimeout> | null = null;
  private hoveredParcelId: string | number | null = null;
  private parcelHoverBound = false;
  private zonePreviewBound = false;
  private parcelLookupSub: Subscription | null = null;
  private subjectSub: Subscription | null = null;

  private readonly onZonePreviewMove = (e: MapMouseEvent): void => {
    if (!this.map || !this.zone.isDrawing()) return;
    this.zone.updatePreview(this.map, [e.lngLat.lng, e.lngLat.lat]);
  };

  private readonly onParcelMouseMove = (e: MapLayerMouseEvent): void => {
    if (!this.map || !e.features?.length || this.zone.isDrawing() || this.is3DMode()) return;
    this.map.getCanvas().style.cursor = 'pointer';
    const fid = e.features[0].id;
    if (fid != null && fid !== this.hoveredParcelId) {
      if (this.hoveredParcelId != null) {
        this.map.setFeatureState({ source: 'parcels', sourceLayer: 'nz_parcels', id: this.hoveredParcelId }, { hover: false });
      }
      this.hoveredParcelId = fid;
      this.map.setFeatureState({ source: 'parcels', sourceLayer: 'nz_parcels', id: fid }, { hover: true });
    }
  };

  private readonly onParcelMouseLeave = (): void => {
    if (!this.map || this.zone.isDrawing()) return;
    this.map.getCanvas().style.cursor = '';
    this.clearHoveredParcel();
  };

  constructor() {
    afterNextRender(() => this.initMap());
  }

  private initMap(): void {
    this.map = new Map({
      container: this.mapContainer().nativeElement,
      style: RASTER_BASE_STYLE,
      center: [174.0, -41.3],
      zoom: 5,
      maxPitch: 60,
      maxTileCacheZoomLevels: 1,
      maxTileCacheSize: 60,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2),
      attributionControl: { compact: true },
    });
    this.map.fitBounds(NZ_BOUNDS, { padding: 20, animate: false });
    this.map.on('style.load', () => this.onStyleLoad());
  }

  private onStyleLoad(): void {
    if (!this.map) return;
    this.hoveredParcelId = null;
    const bm = BASEMAPS.find((b) => b.id === this.activeBasemap())!;
    this.layerService.addSourcesAndLayers(
      this.map,
      bm,
      this.subjectData,
      this.zone.getGeoJSON(),
      this.parcelSelection.currentId,
      this.censusMetric(),
    );
    this.layerService.applyVisibility(this.map, this.layerVisibility(), this.is3DMode());
    if (this.is3DMode()) this.layerService.enableTerrain(this.map);

    if (!this.interactionsReady) {
      this.setupInteractions();
      this.interactionsReady = true;
      this.mapService.setMap(this.map);
    }
    this.syncParcelHoverListeners();
  }

  private setupInteractions(): void {
    if (!this.map) return;

    this.map.on('dblclick', (e) => {
      if (!this.zone.isDrawing()) return;
      e.preventDefault();
      if (this.clickTimer) {
        clearTimeout(this.clickTimer);
        this.clickTimer = null;
      }
      this.setZonePreviewListener(false);
      this.zone.completePolygon(this.map!);
      this.map!.getCanvas().style.cursor = '';
    });

    this.map.on('click', (e: MapMouseEvent) => {
      if (!this.map) return;
      if (this.zone.isDrawing()) {
        const pos: [number, number] = [e.lngLat.lng, e.lngLat.lat];
        if (this.clickTimer) clearTimeout(this.clickTimer);
        this.clickTimer = setTimeout(() => {
          this.zone.addVertex(this.map!, pos);
          this.clickTimer = null;
        }, 220);
        return;
      }

      const activeClickableLayers = CLICKABLE_LAYERS.filter((id) => Boolean(this.map!.getLayer(id)));
      const hit = activeClickableLayers.length
        ? this.map.queryRenderedFeatures(e.point, { layers: activeClickableLayers })
        : [];

      if (!hit.length) {
        this.parcelLookupSub?.unsubscribe();
        this.parcelLookupSub = null;
        this.parcelSelection.clear(this.map);
        this.selectedFeature.set(null);
        return;
      }

      const f = hit[0];
      const layerId = f.layer.id;
      this.selectedFeature.set({
        properties: f.properties as Record<string, unknown>,
        sourceLayer: f.sourceLayer ?? '',
        source: f.source,
        id: f.id,
        lngLat: { lng: e.lngLat.lng, lat: e.lngLat.lat },
      });

      if (layerId === 'parcels-hit' || layerId === 'parcels-fill') {
        this.parcelSelection.select(this.map, f, e.lngLat, () => {
          this.parcelLookupSub?.unsubscribe();
          this.parcelLookupSub = null;
          this.selectedFeature.set(null);
        });
        this.fetchTitleForParcel(f.properties as Record<string, unknown>, f.id);
      } else {
        this.parcelLookupSub?.unsubscribe();
        this.parcelLookupSub = null;
        this.parcelSelection.clear(this.map);
      }
    });
  }

  private syncParcelHoverListeners(): void {
    if (!this.map) return;
    const shouldBind = !this.is3DMode();
    if (shouldBind && !this.parcelHoverBound) {
      this.map.on('mousemove', 'parcels-hit', this.onParcelMouseMove);
      this.map.on('mouseleave', 'parcels-hit', this.onParcelMouseLeave);
      this.parcelHoverBound = true;
    } else if (!shouldBind && this.parcelHoverBound) {
      this.map.off('mousemove', 'parcels-hit', this.onParcelMouseMove);
      this.map.off('mouseleave', 'parcels-hit', this.onParcelMouseLeave);
      this.parcelHoverBound = false;
      this.clearHoveredParcel();
      if (!this.zone.isDrawing()) {
        this.map.getCanvas().style.cursor = '';
      }
    }
  }

  private setZonePreviewListener(enable: boolean): void {
    if (!this.map) return;
    if (enable && !this.zonePreviewBound) {
      this.map.on('mousemove', this.onZonePreviewMove);
      this.zonePreviewBound = true;
    } else if (!enable && this.zonePreviewBound) {
      this.map.off('mousemove', this.onZonePreviewMove);
      this.zonePreviewBound = false;
    }
  }

  private clearHoveredParcel(): void {
    if (this.map && this.hoveredParcelId != null && this.map.getSource('parcels')) {
      this.map.setFeatureState(
        { source: 'parcels', sourceLayer: 'nz_parcels', id: this.hoveredParcelId },
        { hover: false },
      );
    }
    this.hoveredParcelId = null;
  }

  onLayerToggle(layerId: string): void {
    if (!this.map) return;
    const current = this.layerVisibility();
    this.layerVisibility.set({ ...current, [layerId]: !current[layerId] });
    this.layerService.applyVisibility(this.map, this.layerVisibility(), this.is3DMode());
  }

  onToggle3D(): void {
    if (!this.map) return;
    const next = !this.is3DMode();
    this.is3DMode.set(next);
    this.syncParcelHoverListeners();
    if (next) {
      this.layerService.enableTerrain(this.map);
      this.map.flyTo({ pitch: 52, bearing: -10, duration: 900 });
    } else {
      this.layerService.disableTerrain(this.map);
      this.map.flyTo({ pitch: 0, bearing: 0, duration: 900 });
    }
    this.layerService.applyVisibility(this.map, this.layerVisibility(), next);
  }

  onBasemapChange(basemapId: string): void {
    if (!this.map || basemapId === this.activeBasemap()) return;
    this.activeBasemap.set(basemapId);
    const bm = BASEMAPS.find((b) => b.id === basemapId)!;
    this.map.setStyle(bm.type === 'vector' ? bm.styleUrl! : RASTER_BASE_STYLE);
    // style.load fires → onStyleLoad() re-adds all sources/layers
  }

  onSetSubjectProperty(): void {
    const feature = this.selectedFeature();
    if (!feature || feature.source !== 'parcels' || feature.id == null) return;
    this.subjectPropertyId.set(feature.id);

    this.subjectSub?.unsubscribe();
    this.subjectSub = this.featuresService.getFeature('public.nz_parcels', String(feature.id)).subscribe({
      next: (f) => {
        this.subjectData = { type: 'FeatureCollection', features: [f as unknown as Feature] };
        const source = this.map?.getSource('subject-property') as maplibregl.GeoJSONSource | undefined;
        source?.setData(this.subjectData);
      },
      error: () => {},
    });
  }

  private fetchTitleForParcel(props: Record<string, unknown>, featureId?: string | number): void {
    this.parcelLookupSub?.unsubscribe();

    const titleRef = String(props['titles'] ?? '').split(',')[0].trim();
    const fid = Number(featureId ?? 0);

    const title$ = titleRef
      ? this.featuresService.getTitleByRef(titleRef)
      : of(null);
    const addresses$ = fid
      ? this.featuresService.getParcelAddresses(fid)
      : of([] as string[]);

    this.parcelLookupSub = forkJoin({ title: title$, addresses: addresses$ }).subscribe({
      next: ({ title, addresses }) =>
        this.parcelSelection.enrich(title?.properties ?? null, addresses),
      error: () => this.parcelSelection.enrich(null, []),
    });
  }

  onCensusMetricChange(metric: CensusMetric): void {
    this.censusMetric.set(metric);
    if (!this.map) return;
    this.layerService.updateCensusMetric(this.map, metric);
  }

  onGeocoderSelected(result: GeocoderResult): void {
    if (!this.map) return;
    this.geocoderMarker?.remove();
    this.geocoderMarker = new maplibregl.Marker({ color: '#00d4aa' })
      .setLngLat([result.lng, result.lat])
      .addTo(this.map);
    this.map.flyTo({ center: [result.lng, result.lat], zoom: 17, duration: 1200 });
  }

  onToggleDrawZone(): void {
    if (!this.map) return;
    if (this.zone.isDrawing()) {
      this.setZonePreviewListener(false);
      this.zone.cancelDrawing(this.map);
      this.map.getCanvas().style.cursor = '';
    } else {
      this.parcelLookupSub?.unsubscribe();
      this.parcelLookupSub = null;
      this.parcelSelection.clear(this.map);
      this.selectedFeature.set(null);
      this.zone.startDrawing(this.map);
      this.setZonePreviewListener(true);
      this.map.getCanvas().style.cursor = 'crosshair';
    }
  }

  onClearZone(): void {
    if (!this.map) return;
    this.setZonePreviewListener(false);
    this.zone.clearZone(this.map);
    this.map.getCanvas().style.cursor = '';
  }

  ngOnDestroy(): void {
    if (this.clickTimer) clearTimeout(this.clickTimer);
    this.parcelLookupSub?.unsubscribe();
    this.subjectSub?.unsubscribe();
    this.setZonePreviewListener(false);
    this.geocoderMarker?.remove();
    this.mapService.destroy();
  }
}
