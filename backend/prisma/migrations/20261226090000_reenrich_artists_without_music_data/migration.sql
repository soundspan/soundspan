-- Artists that were enriched without Last.fm data have no similar artists or
-- genres. Other services know them, so the worker looks these artists up again.
-- Enrichment keeps what is stored when a lookup finds nothing.
UPDATE "Artist"
SET "enrichmentStatus" = 'pending'
WHERE "enrichmentStatus" = 'completed'
  AND (
    "similarArtistsJson" IS NULL
    OR "similarArtistsJson" = '[]'::jsonb
    OR "genres" IS NULL
    OR "genres" = '[]'::jsonb
  );
