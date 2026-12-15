import { Prisma } from "@prisma/client";
import { processRuntime } from "../config/processRuntime";
import { createPrismaClient } from "./prismaClientFactory";
import { logger } from "./logger";

const { role, poolSource, connectionLimit, poolTimeoutSeconds, logQueries } =
    processRuntime;

/** Shared client with role-specific pg adapter limits. Scripts can supply independent factory options. */
export const prisma = createPrismaClient({
    log: logQueries ? ["query", "error", "warn"] : ["error", "warn"],
    connectionLimit,
    poolTimeoutSeconds,
});

logger
    .child("Database")
    .info(
        `Database connection pool configured: role=${role}, source=${poolSource}, limit=${connectionLimit}, timeout=${poolTimeoutSeconds}s`,
    );

export { Prisma };
