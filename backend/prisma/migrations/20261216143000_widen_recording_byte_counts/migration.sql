-- Widen both byte counters atomically. Both tables and their indexes are rewritten.
-- Acquire both locks before starting either rewrite. See docs/UPGRADING.md.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE "Track", "TranscodedFile" IN ACCESS EXCLUSIVE MODE;
ALTER TABLE "Track" ALTER COLUMN "fileSize" TYPE BIGINT;
ALTER TABLE "TranscodedFile" ALTER COLUMN "cacheSize" TYPE BIGINT;
COMMIT;
