-- Record personal playback and shuffle order so another device can continue the queue.
ALTER TABLE "PlaybackState"
    ADD COLUMN "shuffleOrder" JSONB,
    ADD COLUMN "lastPlayedAt" TIMESTAMP(3);

CREATE INDEX "PlaybackState_userId_lastPlayedAt_idx" ON "PlaybackState"("userId", "lastPlayedAt");
