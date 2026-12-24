import { readdir } from "node:fs/promises";
import path from "node:path";
import { prisma, type Prisma } from "./db";
import { logger } from "./logger";
import { databaseSchema } from "./prismaClientFactory";
import { prismaErrorSummary } from "./prismaErrors";

const log = logger.child("MigrationReadiness");

// Resolves to backend/prisma/migrations from both src/utils and dist/utils.
const MIGRATIONS_DIRECTORY = path.resolve(__dirname, "../../prisma/migrations");
const POLL_INTERVAL_MS = 2_000;
const LOG_INTERVAL_MS = 30_000;
const LOOKUP_TIMEOUT_MS = 5_000;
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

async function readFinishedMigrations(
    tx: Prisma.TransactionClient,
): Promise<Set<string> | "unmanaged" | "empty"> {
    await tx.$queryRaw`SELECT
        set_config('search_path', quote_ident(${databaseSchema()}), true),
        set_config('statement_timeout', ${String(LOOKUP_TIMEOUT_MS)}, true)`;
    const [tables] = await tx.$queryRaw<
        Array<{ history: boolean; schema: boolean }>
    >`SELECT to_regclass('"_prisma_migrations"') IS NOT NULL AS history,
             to_regclass('"SystemSettings"') IS NOT NULL AS schema`;
    if (!tables.history) return tables.schema ? "unmanaged" : "empty";
    const rows = await tx.$queryRaw<Array<{ migration_name: string }>>`
        SELECT migration_name FROM "_prisma_migrations"
         WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    return new Set(rows.map((row) => row.migration_name));
}

/**
 * List the bundled migrations that the database has not finished. Compare all
 * of them, because a later release can add one with an earlier timestamp.
 */
export async function findPendingMigrations(
    bundled: string[],
): Promise<string[]> {
    const finished = await prisma.$transaction(readFinishedMigrations, {
        maxWait: LOOKUP_TIMEOUT_MS,
        timeout: LOOKUP_TIMEOUT_MS,
    });
    // A schema without a history was not created by migrations, for example in
    // development. An empty database is a first start that is still running.
    if (finished === "unmanaged") return [];
    if (finished === "empty") return bundled;
    return bundled.filter((name) => !finished.has(name));
}

interface Wait {
    reason: string;
    retryAfterMs: number;
}

/** Describe why the worker still waits, or return null when it can start. */
async function describeWait(bundled: string[]): Promise<Wait | null> {
    try {
        const pending = await findPendingMigrations(bundled);
        if (pending.length === 0) return null;
        return {
            reason: `${pending.length} database migrations are pending, first ${pending[0]}`,
            retryAfterMs: POLL_INTERVAL_MS,
        };
    } catch (error) {
        const { name, code } = prismaErrorSummary(error) ?? { name: "Error" };
        // The database client logs each failure, so retry at the log interval.
        return {
            reason: `the migration history cannot be read (${code ?? name})`,
            retryAfterMs: LOG_INTERVAL_MS,
        };
    }
}

function pause(delayMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/**
 * Wait until the database has every migration that this build ships. The
 * backend applies them, and a worker of the same release can start first.
 *
 * @param stopped Ends the wait early when the process shuts down.
 * @throws {PendingMigrationsError} When the database is still not ready after 15 minutes.
 */
export async function waitForMigrations(stopped: () => boolean): Promise<void> {
    const bundled = await readBundledMigrations();
    const startedAt = Date.now();
    let loggedAt: number | null = null;
    while (!stopped()) {
        const wait = await describeWait(bundled);
        const now = Date.now();
        if (wait === null) {
            if (loggedAt !== null) log.info("Database migrations are complete");
            return;
        }
        if (now - startedAt >= WAIT_LIMIT_MS)
            throw new PendingMigrationsError(
                `The worker cannot start: ${wait.reason}. Check the backend startup log, or run the migrations if you manage them separately.`,
            );
        if (loggedAt === null || now - loggedAt >= LOG_INTERVAL_MS) {
            log.info(`Waiting for the backend: ${wait.reason}`);
            loggedAt = now;
        }
        await pause(wait.retryAfterMs);
    }
}
