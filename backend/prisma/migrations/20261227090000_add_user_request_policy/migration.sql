-- Per-user request policy, managed by administrators. The defaults keep every
-- request in the review queue and add no personal limit.
ALTER TABLE "User" ADD COLUMN "requestAutoApprove" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "requestOpenLimit" INTEGER,
ADD COLUMN "requestWeeklyLimit" INTEGER;
