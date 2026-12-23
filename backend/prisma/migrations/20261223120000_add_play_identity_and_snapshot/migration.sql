-- Play identity, completion and metadata snapshot. Every column is nullable
-- with no default, so ADD COLUMN is a catalog change with no table rewrite.
-- The backfill and the unique index are separate migrations: the ACCESS
-- EXCLUSIVE lock taken here must not be held while they scan Play.

-- AlterTable
ALTER TABLE "Play"
    ADD COLUMN "clientPlayId" TEXT,
    ADD COLUMN "completedAt" TIMESTAMP(3),
    ADD COLUMN "recordedTrackKey" TEXT,
    ADD COLUMN "recordedTitle" TEXT,
    ADD COLUMN "recordedArtist" TEXT,
    ADD COLUMN "recordedAlbum" TEXT;
