-- Artists that were enriched without Last.fm data have no similar artists or
-- genres. Other services know them, so the worker looks these artists up again.
-- Enrichment keeps what is stored when a lookup finds nothing. The worker only
-- handles artists with albums or streamed songs. The others would stay pending.
UPDATE "Artist" AS artist
SET "enrichmentStatus" = 'pending'
WHERE artist."enrichmentStatus" = 'completed'
  AND (
    artist."similarArtistsJson" IS NULL
    OR artist."similarArtistsJson" = '[]'::jsonb
    OR artist."genres" IS NULL
    OR artist."genres" = '[]'::jsonb
  )
  AND (
    EXISTS (SELECT 1 FROM "Album" WHERE "Album"."artistId" = artist."id")
    OR EXISTS (SELECT 1 FROM "TrackTidal" WHERE "TrackTidal"."artistId" = artist."id")
    OR EXISTS (SELECT 1 FROM "TrackYtMusic" WHERE "TrackYtMusic"."artistId" = artist."id")
  );
