-- Copy the current track identity and metadata onto existing plays whose reference
-- survives. These are ordinary updates: they take row locks only, so reads
-- and new plays continue. The IS NULL guards make a retry safe.

UPDATE "Play" AS p
SET "recordedTrackKey" = 'library:' || t."id",
    "recordedTitle" = t."title",
    "recordedArtist" = ar."name",
    "recordedAlbum" = al."title"
FROM "Track" AS t
JOIN "Album" AS al ON al."id" = t."albumId"
JOIN "Artist" AS ar ON ar."id" = al."artistId"
WHERE p."trackId" = t."id"
  AND p."recordedTrackKey" IS NULL;

UPDATE "Play" AS p
SET "recordedTrackKey" = 'tidal:' || t."tidalId",
    "recordedTitle" = t."title",
    "recordedArtist" = t."artist",
    "recordedAlbum" = t."album"
FROM "TrackTidal" AS t
WHERE p."trackTidalId" = t."id"
  AND p."recordedTrackKey" IS NULL;

UPDATE "Play" AS p
SET "recordedTrackKey" = 'ytmusic:' || t."videoId",
    "recordedTitle" = t."title",
    "recordedArtist" = t."artist",
    "recordedAlbum" = t."album"
FROM "TrackYtMusic" AS t
WHERE p."trackYtMusicId" = t."id"
  AND p."recordedTrackKey" IS NULL;
