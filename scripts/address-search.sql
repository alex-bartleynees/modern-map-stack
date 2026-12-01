-- Trigram + case-insensitive prefix indexes for fast address search.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE INDEX IF NOT EXISTS idx_nz_addresses_full_address_trgm
  ON nz_addresses USING GIN (full_address gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_nz_addresses_full_address_prefix
  ON nz_addresses (LOWER(full_address) text_pattern_ops);

-- pg_featureserv exposes functions in the postgisftw schema as GeoJSON endpoints.
-- GET /functions/postgisftw.address_search/items?q=<text>&lim=<n>
CREATE SCHEMA IF NOT EXISTS postgisftw;

CREATE OR REPLACE FUNCTION postgisftw.address_search(
  q     text    DEFAULT '',
  lim   integer DEFAULT 8
)
RETURNS TABLE(
  address_id   bigint,
  full_address text,
  geom         geometry(Point, 4326)
)
LANGUAGE sql STABLE PARALLEL SAFE
AS $$
  WITH cleaned AS (
    SELECT LOWER(TRIM(q)) AS term, LEAST(GREATEST(lim, 1), 50) AS max_rows
  ),
  prefix_matches AS (
    SELECT
      a.fid::bigint                                AS address_id,
      a.full_address,
      ST_GeometryN(a.geom, 1)::geometry(Point, 4326) AS geom,
      0                                            AS match_rank
    FROM nz_addresses a, cleaned c
    WHERE LENGTH(c.term) >= 3
      AND LOWER(a.full_address) LIKE c.term || '%'
    ORDER BY a.full_address
    LIMIT (SELECT max_rows FROM cleaned)
  ),
  substring_matches AS (
    SELECT
      a.fid::bigint                                AS address_id,
      a.full_address,
      ST_GeometryN(a.geom, 1)::geometry(Point, 4326) AS geom,
      1                                            AS match_rank
    FROM nz_addresses a, cleaned c
    WHERE LENGTH(c.term) >= 3
      AND (SELECT COUNT(*) FROM prefix_matches) < c.max_rows
      AND a.full_address ILIKE '%' || c.term || '%'
      AND a.fid NOT IN (SELECT pm.address_id FROM prefix_matches pm)
    LIMIT (SELECT max_rows FROM cleaned)
  ),
  combined AS (
    SELECT * FROM prefix_matches
    UNION ALL
    SELECT * FROM substring_matches
  )
  SELECT address_id, full_address, geom
  FROM combined
  ORDER BY match_rank, full_address
  LIMIT (SELECT max_rows FROM cleaned);
$$;
