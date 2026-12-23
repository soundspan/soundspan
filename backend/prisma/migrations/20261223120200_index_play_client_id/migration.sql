-- Build the idempotency key CONCURRENTLY so plays are recorded during the
-- build (this file must therefore remain free of explicit BEGIN/COMMIT
-- statements, matching the Track_random_idx precedent). Existing rows have
-- no client id, and NULLs never conflict in a unique index.

-- CreateIndex (re-runnable: a failed CONCURRENTLY build leaves an INVALID
-- index under the target name; drop any leftover before rebuilding)
DROP INDEX IF EXISTS "Play_userId_clientPlayId_key";
CREATE UNIQUE INDEX CONCURRENTLY "Play_userId_clientPlayId_key"
ON "Play"("userId", "clientPlayId");
