#!/bin/bash
set -eo pipefail

DB_HOST="${DB_HOST:-localhost}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-nz_map}"
DB_USER="${DB_USER:-postgres}"
DB_PASS="${DB_PASS:-${POSTGRES_PASSWORD:-postgres}}"

TILES_DIR="$(dirname "$0")/../tiles"
mkdir -p "$TILES_DIR"

PG_CONN="PG:host=$DB_HOST port=$DB_PORT dbname=$DB_NAME user=$DB_USER password=$DB_PASS"

# Stream a PostGIS query straight into tippecanoe → PMTiles.
# Martin auto-serves each file in /tiles by its basename (e.g. nz-buildings).
pmtiles_from_sql() {
  local out_path="$1" layer="$2" minz="$3" maxz="$4" sql="$5"
  shift 5

  echo "Generating $(basename "$out_path") (layer $layer, z$minz-$maxz)..."
  PGPASSWORD="$DB_PASS" ogr2ogr \
    -f GeoJSON /vsistdout/ \
    "$PG_CONN" \
    -sql "$sql" \
    | tippecanoe \
      --output="$out_path" \
      --layer="$layer" \
      --minimum-zoom="$minz" \
      --maximum-zoom="$maxz" \
      --force \
      "$@"
  ls -lh "$out_path"
}

# Contours: 484K lines — drop Z and unused t50_fid.
# Split 100m index contours (z10-14) from minor contours (z11-14) so z10 tiles
# aren't bloated with hidden minor contours, then merge with tile-join.
CONTOURS_IDX_TMP="$TILES_DIR/.nz-contours-index.tmp.pmtiles"
CONTOURS_MIN_TMP="$TILES_DIR/.nz-contours-minor.tmp.pmtiles"
trap 'rm -f "$CONTOURS_IDX_TMP" "$CONTOURS_MIN_TMP"' EXIT

pmtiles_from_sql "$CONTOURS_IDX_TMP" "nz_contours" 10 14 \
  "SELECT elevation, ST_Force2D(geom) AS geom FROM nz_contours WHERE (elevation::int % 100) = 0" \
  --drop-densest-as-needed --simplification=10

pmtiles_from_sql "$CONTOURS_MIN_TMP" "nz_contours" 11 14 \
  "SELECT elevation, ST_Force2D(geom) AS geom FROM nz_contours WHERE (elevation::int % 100) <> 0" \
  --drop-densest-as-needed --simplification=10

echo "Joining contour index + minor archives into nz-contours.pmtiles..."
tile-join \
  --output="$TILES_DIR/nz-contours.pmtiles" \
  --force \
  "$CONTOURS_IDX_TMP" \
  "$CONTOURS_MIN_TMP"
rm -f "$CONTOURS_IDX_TMP" "$CONTOURS_MIN_TMP"
ls -lh "$TILES_DIR/nz-contours.pmtiles"

pmtiles_from_sql "$TILES_DIR/nz-suburbs.pmtiles" "nz_suburbs" 7 14 \
  "SELECT id, name, type, territorial_authority, population_estimate, geom FROM nz_suburbs" \
  --coalesce-densest-as-needed

pmtiles_from_sql "$TILES_DIR/nz-meshblocks.pmtiles" "nz_meshblocks" 6 14 \
  "SELECT mb2019_v1_00, ta2019_v1_00, ta2019_v1_00_name, land_area_sq_km, geom FROM nz_meshblocks" \
  --coalesce-densest-as-needed

# Building footprints overzoom cleanly from z15 in MapLibre; capping at z15
# avoids generating ~600k extra z16-17 tiles and cuts browser cache/RAM footprint.
pmtiles_from_sql "$TILES_DIR/nz-buildings.pmtiles" "nz_buildings" 14 15 \
  "SELECT building_id, suburb_locality, town_city, height_m, geom FROM nz_buildings" \
  --coalesce-densest-as-needed
