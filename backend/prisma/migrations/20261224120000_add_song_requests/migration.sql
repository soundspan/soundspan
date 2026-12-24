-- AlterTable
ALTER TABLE "SystemSettings" ADD COLUMN     "savePlaysAdminId" TEXT,
ADD COLUMN     "saveTidalPlays" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "saveYoutubePlays" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "upgradeYoutubeSongs" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "MusicRequest" ADD COLUMN     "origin" TEXT NOT NULL DEFAULT 'user',
ADD COLUMN     "trackTitle" TEXT;

-- CreateIndex
CREATE INDEX "MusicRequest_origin_status_createdAt_idx" ON "MusicRequest"("origin", "status", "createdAt");

-- CreateIndex
CREATE INDEX "MusicRequest_userId_origin_createdAt_idx" ON "MusicRequest"("userId", "origin", "createdAt");
