-- CreateTable
CREATE TABLE "ChartSong" (
    "songKey" TEXT NOT NULL,
    "rank" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "artistName" TEXT NOT NULL,
    "artistMbid" TEXT,
    "album" TEXT,
    "durationSec" INTEGER,
    "isrc" TEXT,
    "coverUrl" TEXT,
    "listedAt" TIMESTAMP(3) NOT NULL,
    "factsCheckedAt" TIMESTAMP(3),

    CONSTRAINT "ChartSong_pkey" PRIMARY KEY ("songKey")
);
