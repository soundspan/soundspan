import { prismaErrorDiagnostics } from "./prismaErrors";

/** Minimum severity for a log destination. */
export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";
/** Named fields attached to a log entry. */
export type LogContext = Record<string, unknown>;

/** Structured logger with scoped children. */
export interface Logger {
    debug: (message: string, ...args: unknown[]) => void;
    info: (message: string, ...args: unknown[]) => void;
    warn: (message: string, ...args: unknown[]) => void;
    error: (message: string, ...args: unknown[]) => void;
    child: (scope: string) => Logger;
}

const LOG_LEVELS: Record<LogLevel, number> = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
    silent: 4,
};

const DEFAULT_LOG_LEVEL: LogLevel =
    process.env.NODE_ENV === "production" ? "warn" : "debug";

const resolveLogLevel = (): LogLevel => {
    const configured = process.env.LOG_LEVEL?.trim().toLowerCase();

    if (!configured) {
        return DEFAULT_LOG_LEVEL;
    }

    if (Object.prototype.hasOwnProperty.call(LOG_LEVELS, configured)) {
        return configured as LogLevel;
    }

    console.warn(
        `Invalid LOG_LEVEL "${configured}"; falling back to "${DEFAULT_LOG_LEVEL}"`,
    );
    return DEFAULT_LOG_LEVEL;
};

const currentLevel = resolveLogLevel();

function shouldLog(level: LogLevel): boolean {
    return LOG_LEVELS[level] >= LOG_LEVELS[currentLevel];
}

function normalizeError(value: unknown): unknown {
    const summary = prismaErrorDiagnostics(value);
    if (summary) return summary;
    if (!(value instanceof Error)) return value;
    return { name: value.name, message: value.message, stack: value.stack };
}

function normalizeArgument(value: unknown): unknown {
    if (
        !value ||
        typeof value !== "object" ||
        value instanceof Error ||
        Array.isArray(value)
    ) {
        return normalizeError(value);
    }
    const summary = prismaErrorDiagnostics(value);
    if (summary) return summary;

    // Only traverse the immediate fields of a log context, never arbitrary object graphs.
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    const output: LogContext = {};
    for (const [key, field] of Object.entries(value)) {
        output[key] = normalizeError(field);
    }
    return output;
}

function emit(
    level: Exclude<LogLevel, "silent">,
    message: string,
    scope: string | null,
    args: unknown[],
): void {
    if (!shouldLog(level)) {
        return;
    }

    const prefix = scope
        ? `[${level.toUpperCase()}] [${scope}] ${message}`
        : `[${level.toUpperCase()}] ${message}`;

    const method =
        level === "debug"
            ? console.debug
            : level === "info"
              ? console.info
              : level === "warn"
                ? console.warn
                : console.error;

    method("%s", prefix, ...args.map(normalizeArgument));
}

/**
 * Create a logger that prefixes messages with a hierarchical scope.
 */
export function createLogger(scope?: string): Logger {
    const scoped = scope?.trim() || null;

    return {
        debug: (message: string, ...args: unknown[]) =>
            emit("debug", message, scoped, args),
        info: (message: string, ...args: unknown[]) =>
            emit("info", message, scoped, args),
        warn: (message: string, ...args: unknown[]) =>
            emit("warn", message, scoped, args),
        error: (message: string, ...args: unknown[]) =>
            emit("error", message, scoped, args),
        child: (childScope: string) => {
            const trimmed = childScope.trim();
            const nextScope = scoped ? `${scoped}.${trimmed}` : trimmed;
            return createLogger(nextScope);
        },
    };
}

/** Time an operation and propagate its result or failure. */
export async function withLogTiming<T>(
    loggerInstance: Logger,
    operation: string,
    run: () => Promise<T> | T,
    context: LogContext = {},
): Promise<T> {
    const startedAt = Date.now();
    loggerInstance.debug(`${operation} started`, context);

    try {
        const result = await run();
        loggerInstance.debug(`${operation} completed`, {
            ...context,
            durationMs: Date.now() - startedAt,
        });
        return result;
    } catch (error) {
        loggerInstance.error(`${operation} failed`, {
            ...context,
            durationMs: Date.now() - startedAt,
            error,
        });
        throw error;
    }
}

/**
 * Attach a caught failure to the operation context.
 */
export function logErrorWithContext(
    loggerInstance: Logger,
    message: string,
    error: unknown,
    context: LogContext = {},
): void {
    loggerInstance.error(message, {
        ...context,
        error,
    });
}

/** Shared backend logger. */
export const logger = createLogger();
