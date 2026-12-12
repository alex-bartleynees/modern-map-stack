"""Estimate LINZ building heights from a co-registered NZTM DSM and DEM."""
import argparse
import json
import os

import numpy as np
import psycopg2
import rasterio
from psycopg2.extras import execute_batch
from rasterio.features import geometry_mask, geometry_window


def estimate(surface, ground, geometry):
    window = geometry_window(surface, [geometry])
    roof = surface.read(1, window=window, masked=True).astype("float64")
    terrain = ground.read(1, window=window, masked=True).astype("float64")
    inside = geometry_mask([geometry], roof.shape, surface.window_transform(window), invert=True)
    delta = (roof - terrain).filled(np.nan)
    valid = delta[inside & np.isfinite(delta)]
    if valid.size < max(5, 0.8 * inside.sum()):
        return None
    height = round(float(np.median(valid)), 1)
    return height if height > 0 else None


def validate_grid(surface, ground):
    if (surface.crs != rasterio.crs.CRS.from_epsg(2193) or ground.crs != surface.crs
            or surface.transform != ground.transform or surface.shape != ground.shape
            or not surface.transform.is_rectilinear):
        raise ValueError("Expected matching NZTM2000 raster grids")


def enrich(surface, ground, conn, preview):
    with conn.cursor(name="footprints") as footprints, conn.cursor() as updates:
        footprints.execute("""
            WITH tile AS (SELECT ST_MakeEnvelope(%s,%s,%s,%s,2193) AS bounds)
            SELECT building_id, ST_AsGeoJSON(ST_Transform(geom,2193))
            FROM public.nz_buildings CROSS JOIN tile
            WHERE geom && ST_Expand(ST_Transform(bounds,4326), 0.01)
              AND ST_CoveredBy(ST_Transform(geom,2193), bounds)
        """, tuple(surface.bounds))
        count = 0
        while rows := footprints.fetchmany(500):
            values = []
            for building_id, polygon in rows:
                height = estimate(surface, ground, json.loads(polygon))
                if height is not None:
                    values.append((height, building_id))
            if not preview:
                execute_batch(updates, "UPDATE public.nz_buildings SET lidar_height_m=%s WHERE building_id=%s", values)
            count += len(values)
        return count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dsm")
    parser.add_argument("dem")
    parser.add_argument("--preview", action="store_true", help="compute coverage without saving")
    parser.add_argument("--check-inputs", action="store_true", help="validate raster grids without connecting to PostGIS")
    args = parser.parse_args()
    with rasterio.open(args.dsm) as surface, rasterio.open(args.dem) as ground:
        validate_grid(surface, ground)
        if args.check_inputs:
            return
        with psycopg2.connect(host=os.getenv("DB_HOST", "localhost"), port=os.getenv("DB_PORT", "5432"),
                              dbname=os.getenv("DB_NAME", "nz_map"), user=os.getenv("DB_USER", "postgres"),
                              password=os.getenv("DB_PASS") or os.getenv("PGPASSWORD") or
                              os.getenv("POSTGRES_PASSWORD", "postgres")) as conn:
            if not args.preview:
                with conn.cursor() as cur:
                    cur.execute("ALTER TABLE public.nz_buildings ADD COLUMN IF NOT EXISTS lidar_height_m float")
                    cur.execute("CREATE INDEX IF NOT EXISTS nz_buildings_height_id_idx ON public.nz_buildings(building_id)")
            count = enrich(surface, ground, conn, args.preview)
    print(f"{count} building heights {'estimated (preview)' if args.preview else 'saved'}")


if __name__ == "__main__":
    main()
