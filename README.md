# Modern Map Stack Demo

A self-hosted geospatial stack proof-of-concept using real New Zealand data.

## Architecture

```
PostGIS 16 + PostGIS 3.4 (port 5432)
  ├── Martin (port 7100)          → MVT tiles from PostGIS tables + PMTiles files
  ├── pg_featureserv (port 9000)  → OGC Features API + custom SQL functions
  └── Tippecanoe → *.pmtiles → Martin → MapLibre (static pre-tiled layers)

Angular 22 Frontend (port 4200)
  ├── 4 basemaps: LINZ Aerial, OSM, CARTO Dark, CARTO Positron
  ├── Meshblocks        ← PMTiles (Tippecanoe → Martin)
  ├── Contours          ← PMTiles (Tippecanoe → Martin)
  ├── Suburbs           ← PMTiles (Tippecanoe → Martin)
  ├── Buildings 2D/3D   ← PMTiles (Tippecanoe → Martin) + OSM height enrichment
  ├── TA Boundaries     ← Martin (dynamic PostGIS)
  ├── Parcels           ← Martin (dynamic PostGIS)
  ├── Auckland Flood    ← Martin (dynamic PostGIS)
  ├── Census SA2        ← Martin (dynamic PostGIS)
  ├── Terrain           ← AWS Terrain Tiles (Terrarium DEM, external)
  ├── Address Geocoder  ← pg_featureserv function (postgisftw.address_search)
  ├── Parcel addresses  ← pg_featureserv function (postgisftw.parcel_addresses)
  ├── Title register    ← pg_featureserv collection (public.nz_titles)
  ├── Subject Property  ← Inline GeoJSON (ephemeral)
  └── Zone Drawing      ← Inline GeoJSON (ephemeral, point-in-polygon parcel query)
```

### Serving path rationale

| Dataset              | Serving path              | Reason                                              |
| -------------------- | ------------------------- | --------------------------------------------------- |
| Meshblocks (53k)     | PMTiles → Martin          | Large, static — pre-tile once, serve fast           |
| Contours (485k)      | PMTiles → Martin          | Large, static — z8+ only, Z stripped at tile time   |
| Suburbs (6.5k)       | PMTiles → Martin          | Static admin boundaries, no live updates needed     |
| Buildings (3.2M)     | PMTiles → Martin          | Large, static — z14+ only; OSM heights baked in     |
| TAs (68)             | Martin dynamic            | Small, fine to tile live                            |
| Parcels (2.8M)       | Martin dynamic            | Property data should be live/queryable              |
| Flood plains         | Martin dynamic            | Regional layer, moderate complexity                 |
| Census SA2 (2.3k)    | Martin dynamic            | Small, needs dynamic choropleth switching           |
| Terrain DEM          | AWS Terrain Tiles         | RGB-encoded elevation, external CDN, free           |
| Address search       | pg_featureserv function   | Full-text search with pg_trgm, self-hosted          |
| Title lookup         | pg_featureserv collection | Simple property filter by title_no                  |
| Subject property     | Inline GeoJSON            | Ephemeral UI state, no server needed                |
| Zone drawing         | Inline GeoJSON            | Ephemeral draw state, parcel query via client-side  |

## Prerequisites

- Docker + Docker Compose
- Nix + direnv (for the dev shell) — or install manually: `gdal`, `tippecanoe`, `postgresql-client`, `curl`, `jq`

### API Keys

Two separate LINZ keys are required — they are different systems:

| Key                 | Used for                                                                          | Get it at                                          |
| ------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------- |
| `LINZ_KEY`          | WFS bulk downloads from data.linz.govt.nz (parcels, buildings, addresses, titles) | https://data.linz.govt.nz → sign in → API Keys     |
| `LINZ_BASEMAPS_KEY` | Aerial tile basemap in the frontend                                               | https://basemaps.linz.govt.nz → sign in → API Keys |
| `KOORDINATES_KEY`   | Stats NZ data downloads (meshblocks, census SA2)                                  | https://datafinder.stats.govt.nz/my/api/           |

Copy `.env.example` to `.env` and fill in the keys:

```bash
cp .env.example .env
# edit .env with your keys
```

Or export them directly:

```bash
export LINZ_KEY=your_linz_data_key
export KOORDINATES_KEY=your_stats_nz_key
```

The `LINZ_BASEMAPS_KEY` is set in `map-fe/src/app/config/basemaps.config.ts`.

## Running

### 1. Start backend services

```bash
docker compose up -d
```

Starts PostGIS (5432), Martin (7100), pg_featureserv (9000). Wait for all three to be healthy.

### 2. Load data

This downloads ~6GB of NZ data, loads it into PostGIS, builds PMTiles, and installs pg_featureserv functions. Takes 30–60 minutes on first run; subsequent runs skip already-downloaded files.

```bash
LINZ_KEY=your_key KOORDINATES_KEY=your_key bash scripts/load-data.sh
```

Datasets loaded:

| Table                        | Source                        | Size                        |
| ---------------------------- | ----------------------------- | --------------------------- |
| `nz_sa2_census`              | Stats NZ layer 122391         | 2.3k SA2s                   |
| `nz_meshblocks`              | Stats NZ layer 98971          | 53k meshblocks              |
| `nz_territorial_authorities` | Derived from meshblocks       | 68 TAs                      |
| `nz_contours`                | LINZ layer 50768              | 485k contour lines (Topo50) |
| `nz_suburbs`                 | LINZ layer 113764             | 6.5k suburbs & localities   |
| `nz_parcels`                 | LINZ layer 50772              | 2.8M parcels                |
| `nz_buildings`               | LINZ layer 101290             | 3.2M buildings + OSM heights|
| `nz_titles`                  | LINZ layer 50804              | 2.4M titles (no ownership)  |
| `auckland_flood`             | Auckland Council / ArcGIS Hub | ~60k flood polygons         |
| `nz_addresses`               | LINZ layer 123113             | 2.4M addresses              |

After loading, PMTiles are generated for meshblocks, contours, suburbs, and buildings. Martin is restarted automatically.

### Survey-based 3D building heights

MapLibre reads `height_m` from Martin’s building tiles. Tile generation prefers the LINZ LiDAR estimate, falls back to the existing OSM height or storey estimate, and includes `height_source` for inspection. With neither source, the map uses its existing display approximation. Turn on **Buildings** and **3D** at zoom 14 or closer.

Set `LINZ_DSM` to the digital surface model (including roofs) and `LINZ_DEM` to the bare-earth model. Both accept public LINZ HTTPS URLs directly, so you can run the refresh without an AWS account or a separate download.

For another area, choose a survey in the [LINZ elevation catalogue](https://github.com/linz/elevation). Find the tile covering your area under `dsm_1m/2193/` and use the identical filename under `dem_1m/2193/` in the same survey. Check that both grids match, use elevations in metres and share a vertical datum.

This example covers one Auckland 2024 tile. Run from the repo root in the development shell with the usual database environment.

```sh
survey=https://nz-elevation.s3.ap-southeast-2.amazonaws.com/auckland/auckland-part-1_2024
tile=BA32_10000_0101.tiff
# Optional preview before writing heights to PostGIS
python3 scripts/add_lidar_heights.py "$survey/dsm_1m/2193/$tile" "$survey/dem_1m/2193/$tile" --preview
LINZ_DSM="$survey/dsm_1m/2193/$tile" LINZ_DEM="$survey/dem_1m/2193/$tile" bash scripts/refresh.sh --skip-build
```

Quick refresh applies the configured pair to the existing buildings table before regenerating tiles. Add `--skip-pmtiles` to update PostGIS and defer publication. With `--reload-db` or `--full`, refresh replaces the buildings table and reapplies the configured pair. Use mosaics covering all areas you want to retain across reloads. Refresh validates both raster grids before starting services or clearing cached downloads.

Local GeoTIFFs or matched GDAL virtual mosaics also work. For a full import set `LINZ_DSM` and `LINZ_DEM` before running `scripts/load-data.sh`. Outside Nix install the Python packages `rasterio`, `numpy` and `psycopg2`. Process additional pairs before rebuilding the archive. Mosaic adjacent tiles to include buildings crossing a tile boundary.

Each estimate is the median paired DSM minus DEM value across cell centres inside a complete footprint. It requires at least five valid cells and 80% coverage. Trees over roofs and buildings changed since the survey can bias estimates. The resulting extrusion has a flat roof. For pitched roofs, [Roofer](https://innovation.3dbag.nl/roofer/) can reconstruct roof planes from classified point clouds and footprints. Wellington also publishes [existing 3D building models](https://data-wcc.opendata.arcgis.com/maps/4a4a02800abc4e3685a46cd71dcfb9ed/about).


### 3. Verify backend

```bash
# Martin serving all layers
curl -s http://localhost:7100/tiles/catalog | jq '[.[].id]'

# pg_featureserv functions
curl -s 'http://localhost:9000/features/functions/postgisftw.address_search/items?q=Lambton+Quay&lim=3' | jq '[.features[].properties.full_address]'

# PMTiles exist
ls -lh tiles/
```

### 4. Start frontend

```bash
cd map-fe
npm start
```

Open http://localhost:4200

## Frontend features

- **4 basemaps** — LINZ Aerial (raster), OSM (raster), CARTO Dark (vector), CARTO Positron (vector)
- **Layer toggles** — Meshblocks, TA Boundaries, Contours, Suburbs, Parcels, Buildings, Flood Plains, Census SA2
- **3D mode** — toggle button tilts the camera to 52°, enables AWS terrain elevation (1.5× exaggeration), swaps flat buildings for fill-extrusion with real OSM heights where available
- **Address geocoder** — debounced search backed by `postgisftw.address_search` (pg_trgm on 2.4M LINZ addresses, fully self-hosted)
- **Parcel click popup** — shows street address, appellation, title reference, title type/status/issue date/owner count from the LINZ title register
- **Parcel hover highlight** — persistent selection with teal highlight
- **Subject property** — click "Set as Subject Property" on a parcel to mark it with a distinct highlight
- **Map zone tool** — draw a polygon on the map; all parcel popups within the zone are listed in a side panel (client-side point-in-polygon, no server round-trip)
- **Census choropleth** — SA2 polygons colored by dwelling density, home ownership rate, or mould/damp rate (2023 Census); includes legend
- **Auckland flood plains** — color-coded by return period (10yr → 500yr+)
- **Contours** — Topo50 1:50k contours with 100m index contours from z8, minor contours from z11, elevation labels from z12
- **Suburbs** — NZ suburbs and localities boundaries with name labels
- **Stack info panel** — shows which serving path (PMTiles, Martin, pg_featureserv, GeoJSON, Terrain DEM) each layer uses

## Key scripts

| Script                                  | Purpose                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| `scripts/refresh.sh`                    | All-in-one refresh (code, DB indexes/functions, PMTiles, restart; `--reload-db` / `--full`) |
| `scripts/load-data.sh`                  | Download, load, index all datasets; enrich heights; build PMTiles; pg functions  |
| `scripts/generate-pmtiles.sh`           | (Re)generate PMTiles for meshblocks, contours, suburbs, buildings from PostGIS   |
| `scripts/add_osm_heights.sh`            | Fetch OSM heights via Overpass API and spatial-join onto `nz_buildings.height_m` |
| `scripts/derive-ta-from-meshblocks.sql` | Build TA boundaries via ST_Union of meshblocks                                   |
| `scripts/address-search.sql`            | pg_trgm index + `postgisftw.address_search` function                             |
| `scripts/parcel-addresses.sql`          | Pre-compute parcel→address join + `postgisftw.parcel_addresses` function         |

> **After regenerating PMTiles**, restart Martin so it re-reads the files:
> `docker compose restart martin`

## Frontend structure

```
map-fe/src/app/
  config/
    basemaps.config.ts       # basemap definitions + RASTER_BASE_STYLE
  services/
    layer.service.ts         # addSourcesAndLayers, applyVisibility, updateCensusMetric
    parcel-selection.service.ts  # parcel highlight + two-phase popup (parcel → title + address)
    features.service.ts      # pg_featureserv HTTP calls (geocode, title, addresses)
    map.service.ts           # MapLibre Map instance singleton
  components/
    map/                     # main orchestrator component
    layer-control/           # layer toggles + basemap switcher + census metric selector + legend
    geocoder/                # debounced address search input + dropdown
    feature-panel/           # clicked feature attribute panel
    stack-info/              # serving path reference panel
```

## Stack components

| Component            | Version  | Role                                                |
| -------------------- | -------- | --------------------------------------------------- |
| PostgreSQL + PostGIS | 16 + 3.4 | Spatial data store, spatial joins, pg_trgm search   |
| Martin               | latest   | MVT tiles from PostGIS tables; serves PMTiles files |
| pg_featureserv       | latest   | OGC Features API + custom SQL functions             |
| Tippecanoe           | latest   | Builds PMTiles archives from GeoJSON                |
| Angular              | 22       | Frontend — standalone components, signals           |
| MapLibre GL JS       | v5       | WebGL map renderer                                  |

## Links

- [Martin docs](https://maplibre.org/martin/)
- [pg_featureserv docs](https://access.crunchydata.com/documentation/pg_featureserv/latest/)
- [MapLibre GL JS docs](https://maplibre.org/maplibre-gl-js/docs/)
- [PMTiles spec](https://github.com/protomaps/PMTiles)
- [Tippecanoe](https://github.com/felt/tippecanoe)
- [Stats NZ datafinder](https://datafinder.stats.govt.nz)
- [LINZ Data Service](https://data.linz.govt.nz)
