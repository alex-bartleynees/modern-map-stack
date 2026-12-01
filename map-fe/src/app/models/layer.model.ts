export interface SelectedFeature {
  properties: Record<string, unknown>;
  sourceLayer: string;
  source: string;
  id?: string | number;
  lngLat: { lng: number; lat: number };
}
