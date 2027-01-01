-- The one user whose audiobook progress goes to Audiobookshelf. Its API key
-- belongs to one person, so null sends no progress.
ALTER TABLE "SystemSettings" ADD COLUMN "audiobookshelfProgressUserId" TEXT;

ALTER TABLE "SystemSettings" ADD CONSTRAINT "SystemSettings_audiobookshelfProgressUserId_fkey" FOREIGN KEY ("audiobookshelfProgressUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- A server with one user keeps its sync. With several users, only the
-- administrator knows who owns the key.
UPDATE "SystemSettings"
SET "audiobookshelfProgressUserId" = (SELECT min("id") FROM "User")
WHERE "audiobookshelfEnabled" AND (SELECT count(*) FROM "User") = 1;
