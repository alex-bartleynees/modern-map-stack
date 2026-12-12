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

generate_buildings() (
  local lidar_column
  lidar_column=$(PGPASSWORD="$DB_PASS" psql -XAt -v ON_ERROR_STOP=1 -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -c "
    SELECT CASE WHEN EXISTS (SELECT FROM information_schema.columns WHERE table_schema='public'
      AND table_name='nz_buildings' AND column_name='lidar_height_m') THEN 'lidar_height_m' ELSE 'NULL::float' END")
  # Building footprints overzoom cleanly from z15 in MapLibre; capping at z15
  # avoids generating ~600k extra z16-17 tiles and cuts browser cache/RAM footprint.
  local build_dir
  build_dir=$(mktemp -d "$TILES_DIR/buildings.XXXXXXXX")
  trap 'rm -f "$build_dir/nz-buildings.pmtiles"; rmdir "$build_dir"' EXIT
  pmtiles_from_sql "$build_dir/nz-buildings.pmtiles" "nz_buildings" 14 15 \
    "SELECT building_id, suburb_locality, town_city, COALESCE($lidar_column, height_m) AS height_m,
            CASE WHEN $lidar_column IS NOT NULL THEN 'LINZ LiDAR median'
                 WHEN height_m IS NOT NULL THEN 'OpenStreetMap' END AS height_source, geom FROM nz_buildings" \
    --drop-densest-as-needed
  mv "$build_dir/nz-buildings.pmtiles" "$TILES_DIR/nz-buildings.pmtiles"
)

if [[ ${1:-} == --buildings-only ]]; then
  generate_buildings
  exit
fi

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

generate_buildings
