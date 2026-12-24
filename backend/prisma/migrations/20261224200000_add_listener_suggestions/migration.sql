-- CreateTable
CREATE TABLE "ListenerSuggestion" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "artistKey" TEXT NOT NULL,
    "artistName" TEXT NOT NULL,
    "artistMbid" TEXT,
    "reason" TEXT NOT NULL,
    "reasonArtist" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "shownOn" DATE NOT NULL,
    "hiddenAt" TIMESTAMP(3),

    CONSTRAINT "ListenerSuggestion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ListenerSuggestion_userId_shownOn_idx" ON "ListenerSuggestion"("userId", "shownOn");

-- CreateIndex
CREATE UNIQUE INDEX "ListenerSuggestion_userId_artistKey_key" ON "ListenerSuggestion"("userId", "artistKey");

-- AddForeignKey
ALTER TABLE "ListenerSuggestion" ADD CONSTRAINT "ListenerSuggestion_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
