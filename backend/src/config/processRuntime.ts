import { z } from "zod";
import { parseEnvInt } from "../utils/envParsers";
import { logger } from "../utils/logger";
import { MAX_POOL_TIMEOUT_SECONDS } from "./database";

const roles = z.enum(["api", "worker", "all"]);
type Role = z.infer<typeof roles>;
const DEFAULT_LIMIT = { api: 8, worker: 4, all: 12 } as const satisfies Record<
    Role,
    number
>;
const DEFAULT_TIMEOUT_SECONDS = 30;
const DEFAULT_HEALTH_PORT = 3010;

function resolveRole(
    input: string | undefined,
    entrypoint: string | undefined,
) {
    const raw = input?.trim().toLowerCase();
    const parsed = roles.safeParse(raw);
    if (parsed.success)
        return { role: parsed.data, source: "env", invalid: false };
    // Both the compiled index and the development server run API + workers.
    const worker = /(?:^|[\\/])worker\.(?:js|ts)$/i.test(entrypoint ?? "");
    const role: Role = worker ? "worker" : "all";
    const source = worker
        ? "role-inferred(entrypoint-worker)"
        : "role-inferred(default-all)";
    return { role, source, invalid: Boolean(raw) };
}

function parseSetting(
    value: string | undefined,
    minimum = Number.MIN_SAFE_INTEGER,
    maximum = Number.MAX_SAFE_INTEGER,
) {
    const parsed = parseEnvInt(value, NaN);
    if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
        return { value: undefined, invalid: Boolean(value?.trim()) };
    }
    return { value: parsed, invalid: false };
}

function resolvePool(
    role: Role,
    source: string,
    sizeInput: string | undefined,
    timeoutInput: string | undefined,
) {
    const size = parseSetting(sizeInput);
    const timeout = parseSetting(
        timeoutInput,
        Number.MIN_SAFE_INTEGER,
        MAX_POOL_TIMEOUT_SECONDS,
    );
    const connectionLimit =
        size.value === undefined
            ? DEFAULT_LIMIT[role]
            : Math.max(1, size.value);
    const poolTimeoutSeconds = timeout.value ?? DEFAULT_TIMEOUT_SECONDS;
    if (poolTimeoutSeconds <= 0)
        throw new RangeError("DATABASE_POOL_TIMEOUT must be positive");
    return {
        connectionLimit,
        poolTimeoutSeconds,
        poolSource:
            size.value === undefined
                ? source + ":role-default(" + role + ")"
                : "env",
        invalidSize: size.invalid,
        invalidTimeout: timeout.invalid,
    };
}

function loadProcessRuntime() {
    const { role, source, invalid } = resolveRole(
        process.env.BACKEND_PROCESS_ROLE,
        process.argv[1],
    );
    const pool = resolvePool(
        role,
        source,
        process.env.DATABASE_POOL_SIZE,
        process.env.DATABASE_POOL_TIMEOUT,
    );
    const port = parseSetting(process.env.WORKER_HEALTH_PORT, 1, 65_535);
    const log = logger.child("ProcessConfig");
    if (invalid)
        log.warn('Invalid BACKEND_PROCESS_ROLE, defaulting to "' + role + '"');
    if (pool.invalidSize)
        log.warn("Invalid DATABASE_POOL_SIZE, using role default");
    if (pool.invalidTimeout)
        log.warn(
            "Invalid DATABASE_POOL_TIMEOUT, defaulting to " +
                DEFAULT_TIMEOUT_SECONDS,
        );
    return Object.freeze({
        role,
        connectionLimit: pool.connectionLimit,
        poolTimeoutSeconds: pool.poolTimeoutSeconds,
        poolSource: pool.poolSource,
        logQueries:
            process.env.NODE_ENV === "development" &&
            process.env.LOG_QUERIES === "true",
        workerHealthPort: port.value ?? DEFAULT_HEALTH_PORT,
        invalidWorkerPort: port.invalid,
    });
}

/** Shared startup snapshot for the entrypoint and its module-scoped Prisma client. */
export const processRuntime = loadProcessRuntime();
