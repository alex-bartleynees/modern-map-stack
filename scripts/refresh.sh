#!/usr/bin/env bash
set -euo pipefail

# Refresh the Modern Map Stack (hobby / single-host prod deployment).
#
# Modes:
#   ./scripts/refresh.sh                Refresh code/containers, DB indexes & functions,
#                                       regenerate PMTiles from PostGIS, and restart services.
#   ./scripts/refresh.sh --reload-db    Re-import all tables from existing ./data/ files,
#                                       re-enrich building heights, rebuild PMTiles, restart stack.
#   ./scripts/refresh.sh --full         Delete cached ./data/ files, re-download all upstream
#                                       LINZ/StatsNZ/Auckland datasets, reload PostGIS,
#                                       rebuild PMTiles, and restart stack.
#
# Set LINZ_DSM and LINZ_DEM together to update building heights in any mode.
#
# Optional flags:
#   --skip-pmtiles   Skip regenerating PMTiles (useful if only updating code or DB functions)
#   --skip-build     Skip rebuilding the map-fe Docker image
#   -h, --help       Show this help message

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT_DIR"

MODE="quick"
SKIP_PMTILES=false
SKIP_BUILD=false

usage() {
  sed -n '/^# Refresh the Modern/,/^#   -h, --help/p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --full|--redownload)
      MODE="full"
      shift
      ;;
    --reload-db)
      MODE="reload-db"
      shift
      ;;
    --skip-pmtiles)
      SKIP_PMTILES=true
      shift
      ;;
    --skip-build)
      SKIP_BUILD=true
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Load .env if present (without overriding variables already exported in the environment).
if [[ -f "$ROOT_DIR/.env" ]]; then
  while IFS='=' read -r key val; do
    [[ -z "$key" || "$key" =~ ^[[:space:]]*# ]] && continue
    key="${key// /}"
    val="${val%\"}"
    val="${val#\"}"
    val="${val%\'}"
    val="${val#\'}"
    if [[ -z "${!key+x}" ]]; then
      export "$key=$val"
    fi
  done < "$ROOT_DIR/.env"
fi

DB_HOST="${DB_HOST:-127.0.0.1}"
DB_PORT="${DB_PORT:-5432}"
DB_NAME="${DB_NAME:-nz_map}"
DB_USER="${DB_USER:-postgres}"
DB_PASS="${DB_PASS:-${POSTGRES_PASSWORD:-}}"
export DB_HOST DB_PORT DB_NAME DB_USER DB_PASS

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "ERROR: required command '$1' not found in PATH." >&2
    exit 1
  fi
}

run_psql() {
  docker compose exec -T postgis psql -v ON_ERROR_STOP=1 -U "$DB_USER" -d "$DB_NAME" "$@"
}

wait_for_postgis() {
  echo "Waiting for PostGIS..."
  for _ in $(seq 1 30); do
    if docker compose exec -T postgis pg_isready -U "$DB_USER" -d "$DB_NAME" >/dev/null 2>&1; then
      echo "PostGIS is ready."
      return 0
    fi
    sleep 2
  done
  echo "ERROR: PostGIS did not become ready in time." >&2
  exit 1
}

wait_for_http() {
  local name="$1" url="$2"
  echo "Checking $name ($url)..."
  for _ in $(seq 1 20); do
    if curl -fsS "$url" >/dev/null 2>&1; then
      echo "  $name is healthy."
      return 0
    fi
    sleep 2
  done
  echo "WARNING: $name did not respond at $url within timeout." >&2
  return 1
}

# Pre-flight checks before touching data or containers.
require_cmd docker
require_cmd curl

if [[ -z "$DB_PASS" ]]; then
  echo "ERROR: POSTGRES_PASSWORD (or DB_PASS) is not set. Add it to .env or export it." >&2
  exit 1
fi

if [[ "$MODE" == "full" ]]; then
  if [[ -z "${LINZ_KEY:-}" || -z "${KOORDINATES_KEY:-}" ]]; then
    echo "ERROR: --full requires LINZ_KEY and KOORDINATES_KEY in .env or environment." >&2
    exit 1
  fi
fi

if [[ "$MODE" != "quick" || "$SKIP_PMTILES" == false ]]; then
  require_cmd psql
  require_cmd ogr2ogr
fi

if [[ "$SKIP_PMTILES" == false ]]; then
  require_cmd tippecanoe
  require_cmd tile-join
fi

if [[ -n ${LINZ_DSM:-} || -n ${LINZ_DEM:-} ]]; then
  : "${LINZ_DSM:?Set LINZ_DSM and LINZ_DEM together}" "${LINZ_DEM:?Set LINZ_DSM and LINZ_DEM together}"
  require_cmd python3
  python3 "$SCRIPT_DIR/add_lidar_heights.py" "$LINZ_DSM" "$LINZ_DEM" --check-inputs
fi

echo "=== Refresh mode: $MODE (skip_pmtiles=$SKIP_PMTILES, skip_build=$SKIP_BUILD) ==="

# 1. Ensure PostGIS is running before DB operations.
echo ""
echo "[1/6] Starting PostGIS..."
docker compose up -d postgis
wait_for_postgis

# 2. Optional full re-download / DB reload.
if [[ "$MODE" == "full" ]]; then
  echo ""
  echo "[2/6] Clearing cached downloads in ./data/ and running full load-data.sh..."
  rm -f "$ROOT_DIR/data/"*.gpkg "$ROOT_DIR/data/"*.gpkg.aux.xml "$ROOT_DIR/data/"*.geojson "$ROOT_DIR/data/"*.zip
  SKIP_PMTILES="$SKIP_PMTILES" bash "$SCRIPT_DIR/load-data.sh"
elif [[ "$MODE" == "reload-db" ]]; then
  echo ""
  echo "[2/6] Reloading PostGIS tables from existing ./data/ files..."
  SKIP_PMTILES="$SKIP_PMTILES" bash "$SCRIPT_DIR/load-data.sh"
else
  echo ""
  echo "[2/6] Keeping existing PostGIS tables (pass --reload-db or --full to re-import)."
  if [[ -n ${LINZ_DSM:-} ]]; then
    python3 "$SCRIPT_DIR/add_lidar_heights.py" "$LINZ_DSM" "$LINZ_DEM"
  fi
fi

# 3. Apply SQL functions, indexes, drop legacy duplicate spatial indexes, and ANALYZE.
echo ""
echo "[3/6] Updating PostGIS indexes, functions, and planner stats..."
run_psql -c "
  DROP INDEX IF EXISTS
    nz_sa2_census_geom_geom_idx,
    nz_meshblocks_geom_geom_idx,
    nz_parcels_geom_geom_idx,
    nz_contours_geom_geom_idx,
    nz_suburbs_geom_geom_idx,
    nz_buildings_geom_geom_idx,
    nz_titles_geom_geom_idx,
    auckland_flood_geom_geom_idx,
    nz_addresses_geom_geom_idx;
"
run_psql < "$SCRIPT_DIR/address-search.sql"
run_psql -c "ANALYZE;"

# 4. Regenerate PMTiles (skip if load-data.sh already regenerated them or --skip-pmtiles was set).
echo ""
if [[ "$SKIP_PMTILES" == true ]]; then
  echo "[4/6] Skipping PMTiles regeneration (--skip-pmtiles)."
elif [[ "$MODE" == "full" || "$MODE" == "reload-db" ]]; then
  echo "[4/6] PMTiles already regenerated by load-data.sh."
else
  echo "[4/6] Regenerating PMTiles from PostGIS..."
  bash "$SCRIPT_DIR/generate-pmtiles.sh"
fi

# 5. Rebuild frontend (if requested) and restart services so Martin/pg_featureserv reload config & tiles.
echo ""
echo "[5/6] Bringing up services and restarting Martin & pg_featureserv..."
if [[ "$SKIP_BUILD" == true ]]; then
  docker compose up -d
else
  docker compose up -d --build map-fe
  docker compose up -d
fi
docker compose restart martin pg_featureserv

# 6. Smoke checks.
echo ""
echo "[6/6] Running health checks..."
wait_for_http "Martin" "http://127.0.0.1:7100/tiles/catalog"
wait_for_http "pg_featureserv" "http://127.0.0.1:9000/features/functions/postgisftw.address_search/items?q=Lambton+Quay&lim=1"
wait_for_http "Frontend (nginx)" "http://127.0.0.1:8000/"

echo ""
echo "=== Refresh complete ==="
ls -lh "$ROOT_DIR/tiles/"*.pmtiles 2>/dev/null || true

