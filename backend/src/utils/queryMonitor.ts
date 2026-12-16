import type { Prisma, PrismaClient } from "@prisma/client";
import type { Logger } from "./logger";

const SLOW_QUERY_THRESHOLD_MS = 100;

type DatabaseLog = Pick<Logger, "debug" | "warn" | "error">;
type EventSource = Pick<
    PrismaClient<Prisma.PrismaClientOptions, Prisma.LogLevel>,
    "$on"
>;

/** Direct runtime diagnostics to event handlers. Stdout logging bypasses redaction. */
export function databaseEvents(logQueries: boolean): Prisma.LogDefinition[] {
    const events: Prisma.LogDefinition[] = [
        { emit: "event", level: "error" },
        { emit: "event", level: "warn" },
    ];
    if (logQueries) events.push({ emit: "event", level: "query" });
    return events;
}

function reportTiming(log: DatabaseLog, durationMs: number) {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
        log.warn("Invalid database query timing");
        return;
    }
    if (durationMs > SLOW_QUERY_THRESHOLD_MS) {
        log.warn("Slow database query", { durationMs });
        return;
    }
    log.debug("Database query completed", { durationMs });
}

/** Register once per runtime client. Never forward raw SQL, parameters, targets or messages. */
export function monitorDatabase(
    client: EventSource,
    log: DatabaseLog,
    logQueries: boolean,
): void {
    client.$on("error", () => log.error("Database operation failed"));
    client.$on("warn", () => log.warn("Database client warning"));
    if (logQueries)
        client.$on("query", (event) => reportTiming(log, event.duration));
}
