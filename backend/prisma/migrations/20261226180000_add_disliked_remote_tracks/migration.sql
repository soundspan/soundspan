-- CreateTable
CREATE TABLE "DislikedRemoteTrack" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "trackTidalId" TEXT,
    "trackYtMusicId" TEXT,
    "dislikedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DislikedRemoteTrack_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "DislikedRemoteTrack_one_provider_check" CHECK (num_nonnulls("trackTidalId", "trackYtMusicId") = 1)
);

-- CreateIndex
CREATE INDEX "DislikedRemoteTrack_trackTidalId_idx" ON "DislikedRemoteTrack"("trackTidalId");

-- CreateIndex
CREATE INDEX "DislikedRemoteTrack_trackYtMusicId_idx" ON "DislikedRemoteTrack"("trackYtMusicId");

-- CreateIndex
CREATE UNIQUE INDEX "DislikedRemoteTrack_userId_trackTidalId_key" ON "DislikedRemoteTrack"("userId", "trackTidalId");

-- CreateIndex
CREATE UNIQUE INDEX "DislikedRemoteTrack_userId_trackYtMusicId_key" ON "DislikedRemoteTrack"("userId", "trackYtMusicId");

-- AddForeignKey
ALTER TABLE "DislikedRemoteTrack" ADD CONSTRAINT "DislikedRemoteTrack_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DislikedRemoteTrack" ADD CONSTRAINT "DislikedRemoteTrack_trackTidalId_fkey" FOREIGN KEY ("trackTidalId") REFERENCES "TrackTidal"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DislikedRemoteTrack" ADD CONSTRAINT "DislikedRemoteTrack_trackYtMusicId_fkey" FOREIGN KEY ("trackYtMusicId") REFERENCES "TrackYtMusic"("id") ON DELETE CASCADE ON UPDATE CASCADE;
