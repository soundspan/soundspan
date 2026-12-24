import { readdir } from "node:fs/promises";
import path from "node:path";
import { prisma } from "./db";
import { logger } from "./logger";
import { prismaErrorSummary } from "./prismaErrors";

const log = logger.child("MigrationReadiness");

// Resolves to backend/prisma/migrations from both src/utils and dist/utils.
const MIGRATIONS_DIRECTORY = path.resolve(__dirname, "../../prisma/migrations");
const POLL_INTERVAL_MS = 2_000;
const LOG_INTERVAL_MS = 30_000;
// Data migrations on a large library can take minutes. A restart waits again.
const WAIT_LIMIT_MS = 15 * 60_000;

/** The wait ended without the migrations that this build needs. */
export class PendingMigrationsError extends Error {}

/** List the migrations that this build ships. */
export async function readBundledMigrations(
    directory = MIGRATIONS_DIRECTORY,
): Promise<string[]> {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
}

/**
 * List the bundled migrations that the database has not finished. Compare all
 * of them, because a later release can add one with an earlier timestamp.
 */
export async function findPendingMigrations(
    bundled: string[],
): Promise<string[]> {
    const [tables] = await prisma.$queryRaw<
        Array<{ history: boolean; schema: boolean }>
    >`SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS history,
             to_regclass('"SystemSettings"') IS NOT NULL AS schema`;
    // A schema without a history was not created by migrations, for example in
    // development. An empty database is a first start that is still running.
    if (!tables.history) return tables.schema ? [] : bundled;
    const finished = await prisma.$queryRaw<Array<{ migration_name: string }>>`
        SELECT migration_name FROM "_prisma_migrations"
         WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    const applied = new Set(finished.map((row) => row.migration_name));
    return bundled.filter((name) => !applied.has(name));
}

/** A failed lookup counts as pending. The next poll tries again. */
async function pollPending(bundled: string[]): Promise<string[]> {
    try {
        return await findPendingMigrations(bundled);
    } catch (error) {
        log.warn("Could not read the migration history", {
            cause: prismaErrorSummary(error) ?? "Unknown",
        });
        return bundled;
    }
}

function pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
}

/**
 * Wait until the database has every migration that this build ships. The
 * backend applies them, and a worker of the same release can start first.
 *
 * @param stopped Ends the wait early when the process shuts down.
 * @throws {PendingMigrationsError} When migrations are still pending after 15 minutes.
 */
export async function waitForMigrations(stopped: () => boolean): Promise<void> {
    const bundled = await readBundledMigrations();
    const startedAt = Date.now();
    let loggedAt: number | null = null;
    while (!stopped()) {
        const pending = await pollPending(bundled);
        const now = Date.now();
        if (pending.length === 0) {
            if (loggedAt !== null) log.info("Database migrations are complete");
            return;
        }
        if (now - startedAt >= WAIT_LIMIT_MS)
            throw new PendingMigrationsError(
                `Database migrations are still pending: ${pending.length}, first ${pending[0]}. Check the backend startup log, or run the migrations if you manage them separately.`,
            );
        if (loggedAt === null || now - loggedAt >= LOG_INTERVAL_MS) {
            log.info("Waiting for the backend to apply database migrations", {
                pending: pending.length,
                first: pending[0],
            });
            loggedAt = now;
        }
        await pause();
    }
}
