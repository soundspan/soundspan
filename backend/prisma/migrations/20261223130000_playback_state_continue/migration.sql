-- Record personal playback, shuffle order and mixed media so another device can continue the queue.
ALTER TABLE "PlaybackState"
    ADD COLUMN "shuffleOrder" JSONB,
    ADD COLUMN "isMixedQueue" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "lastPlayedAt" TIMESTAMP(3);

CREATE INDEX "PlaybackState_userId_lastPlayedAt_idx" ON "PlaybackState"("userId", "lastPlayedAt");
