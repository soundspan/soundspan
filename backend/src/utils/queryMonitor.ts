import { prismaLogMessage } from "./prismaErrors";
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

function reportTiming(
    log: DatabaseLog,
    { duration: durationMs, query }: Prisma.QueryEvent,
) {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
        log.warn("Invalid database query timing");
        return;
    }
    if (durationMs > SLOW_QUERY_THRESHOLD_MS) {
        log.warn("Slow database query", {
            durationMs,
            query: query.replace(/\s+/g, " ").trim().slice(0, 2000),
        });
        return;
    }
    log.debug("Database query completed", { durationMs });
}

/** Register once per runtime client. Never forward bound parameters. */
export function monitorDatabase(
    client: EventSource,
    log: DatabaseLog,
    logQueries: boolean,
): void {
    client.$on("error", ({ message, target }) =>
        log.error("Database operation failed", {
            message: prismaLogMessage(message),
            target,
        }),
    );
    client.$on("warn", ({ message, target }) =>
        log.warn("Database client warning", {
            message: prismaLogMessage(message),
            target,
        }),
    );
    if (logQueries) client.$on("query", (event) => reportTiming(log, event));
}
