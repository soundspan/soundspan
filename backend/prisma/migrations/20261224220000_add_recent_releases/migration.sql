-- CreateTable
CREATE TABLE "RecentRelease" (
    "rgMbid" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "artistName" TEXT NOT NULL,
    "artistCredit" TEXT NOT NULL,
    "artistMbids" TEXT[],
    "primaryType" TEXT NOT NULL,
    "releaseDate" DATE NOT NULL,

    CONSTRAINT "RecentRelease_pkey" PRIMARY KEY ("rgMbid")
);

-- CreateTable
CREATE TABLE "ReleaseArtistCheck" (
    "artistMbid" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReleaseArtistCheck_pkey" PRIMARY KEY ("artistMbid")
);

-- CreateTable
CREATE TABLE "ListenerRelease" (
    "userId" TEXT NOT NULL,
    "rgMbid" TEXT NOT NULL,
    "shownOn" DATE,
    "hiddenAt" TIMESTAMP(3),

    CONSTRAINT "ListenerRelease_pkey" PRIMARY KEY ("userId","rgMbid")
);

-- CreateIndex
CREATE INDEX "RecentRelease_releaseDate_idx" ON "RecentRelease"("releaseDate");

-- CreateIndex
CREATE INDEX "RecentRelease_artistMbids_idx" ON "RecentRelease" USING GIN ("artistMbids");

-- CreateIndex
CREATE INDEX "ReleaseArtistCheck_checkedAt_idx" ON "ReleaseArtistCheck"("checkedAt");

-- CreateIndex
CREATE INDEX "ListenerRelease_shownOn_idx" ON "ListenerRelease"("shownOn");

-- AddForeignKey
ALTER TABLE "ListenerRelease" ADD CONSTRAINT "ListenerRelease_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
