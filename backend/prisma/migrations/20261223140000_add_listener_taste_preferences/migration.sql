-- CreateEnum
CREATE TYPE "ListenerTasteStatus" AS ENUM ('PENDING', 'COMPLETED', 'SKIPPED');

-- CreateTable
CREATE TABLE "ListenerTasteProfile" (
    "userId" TEXT NOT NULL,
    "status" "ListenerTasteStatus" NOT NULL DEFAULT 'PENDING',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ListenerTasteProfile_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "ListenerArtistPreference" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "artistId" TEXT,
    "artistMbid" TEXT,
    "artistName" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "ListenerArtistPreference_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ListenerGenrePreference" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "genre" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "ListenerGenrePreference_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ListenerArtistPreference_artistId_idx" ON "ListenerArtistPreference"("artistId");

-- CreateIndex
CREATE UNIQUE INDEX "ListenerArtistPreference_userId_artistId_key" ON "ListenerArtistPreference"("userId", "artistId");

-- CreateIndex
CREATE UNIQUE INDEX "ListenerGenrePreference_userId_genre_key" ON "ListenerGenrePreference"("userId", "genre");

-- AddForeignKey
ALTER TABLE "ListenerTasteProfile" ADD CONSTRAINT "ListenerTasteProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListenerArtistPreference" ADD CONSTRAINT "ListenerArtistPreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListenerArtistPreference" ADD CONSTRAINT "ListenerArtistPreference_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ListenerGenrePreference" ADD CONSTRAINT "ListenerGenrePreference_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

