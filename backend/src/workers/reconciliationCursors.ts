/** Stores where a later track reconciliation run continues. */
import type { ReconciliationCursor } from "../services/trackReconciliation";
import { logger } from "../utils/logger";
import { runSchedulerRedisCommand } from "../utils/schedulerClaim";

const log = logger.child("WorkerScheduler");

const TRACK_RECONCILIATION_CURSOR_KEY =
    "scheduler:cursor:track-mapping-reconcile";
const MAX_RECONCILIATION_CURSOR_BYTES = 512;

function parseReconciliationCursor(value: string): ReconciliationCursor | null {
    if (value.length > MAX_RECONCILIATION_CURSOR_BYTES) return null;

    let parsed: unknown;
    try {
        parsed = JSON.parse(value);
    } catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;

    const candidate = parsed as Record<string, unknown>;
    if (
        typeof candidate.id !== "string" ||
        candidate.id.length === 0 ||
        candidate.id.length > 128 ||
        typeof candidate.createdAt !== "string"
    ) {
        return null;
    }

    const createdAt = new Date(candidate.createdAt);
    if (Number.isNaN(createdAt.getTime())) return null;
    return { id: candidate.id, createdAt };
}

/** Read where the next reconciliation window starts. */
export async function loadReconciliationCursor(): Promise<
    ReconciliationCursor | undefined
> {
    const stored = await runSchedulerRedisCommand(
        "track reconciliation cursor load",
        "retry-safe",
        (client) => client.get(TRACK_RECONCILIATION_CURSOR_KEY),
    );
    if (!stored) return undefined;

    const cursor = parseReconciliationCursor(stored);
    if (cursor) return cursor;

    log.warn("Discarding invalid persisted track reconciliation cursor");
    await runSchedulerRedisCommand(
        "invalid track reconciliation cursor removal",
        "once",
        (client) => client.del(TRACK_RECONCILIATION_CURSOR_KEY),
    );
    return undefined;
}

/** Store where the next reconciliation window starts, or start over. */
export async function saveReconciliationCursor(
    cursor: ReconciliationCursor | null,
): Promise<void> {
    if (!cursor) {
        await runSchedulerRedisCommand(
            "track reconciliation cursor clear",
            "once",
            (client) => client.del(TRACK_RECONCILIATION_CURSOR_KEY),
        );
        return;
    }

    const stored = JSON.stringify({
        id: cursor.id,
        createdAt: cursor.createdAt.toISOString(),
    });
    await runSchedulerRedisCommand(
        "track reconciliation cursor save",
        "once",
        (client) => client.set(TRACK_RECONCILIATION_CURSOR_KEY, stored),
    );
}
