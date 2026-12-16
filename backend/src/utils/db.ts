import { Prisma, type PrismaClient } from "@prisma/client";
import { processRuntime } from "../config/processRuntime";
import { createPrismaClient } from "./prismaClientFactory";
import { logger } from "./logger";
import { databaseEvents, monitorDatabase } from "./queryMonitor";

const { role, poolSource, connectionLimit, poolTimeoutSeconds, logQueries } =
    processRuntime;

const log = logger.child("Database");
const database = createPrismaClient({
    log: databaseEvents(logQueries),
    connectionLimit,
    poolTimeoutSeconds,
});

monitorDatabase(database, log, logQueries);
log.info(
    `Database connection pool configured: role=${role}, source=${poolSource}, limit=${connectionLimit}, timeout=${poolTimeoutSeconds}s`,
);

/** Shared client with role-specific pg adapter limits and payload-free diagnostics. */
export const prisma: PrismaClient = database;
export { Prisma };
