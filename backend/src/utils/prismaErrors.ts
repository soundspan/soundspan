type ErrorRecord = Record<string, unknown>;

function asRecord(value: unknown): ErrorRecord | null {
    return typeof value === "object" && value !== null
        ? (value as ErrorRecord)
        : null;
}

const databaseErrorNames = new Set([
    "PrismaClientKnownRequestError",
    "PrismaClientUnknownRequestError",
    "PrismaClientValidationError",
    "PrismaClientInitializationError",
    "PrismaClientRustPanicError",
]);

/** Keep only Prisma class names and stable codes. Messages and stacks may contain input. */
export function prismaErrorSummary(
    error: unknown,
): { name: string; code?: string } | null {
    const record = asRecord(error);
    const name = record?.name;
    if (typeof name !== "string" || !databaseErrorNames.has(name)) return null;
    const code = record?.code ?? record?.errorCode;
    return typeof code === "string" && /^P[0-9]{4}$/.test(code)
        ? { name, code }
        : { name };
}

function stringNames(value: unknown): string[] {
    if (typeof value === "string") return [value];
    if (!Array.isArray(value)) return [];
    return value
        .slice(0, 10)
        .filter((item): item is string => typeof item === "string");
}

function constraintNames(value: unknown): string[] {
    const constraint = asRecord(value);
    return [
        ...stringNames(value),
        ...stringNames(constraint?.fields),
        ...stringNames(constraint?.index),
    ];
}

function adapterCause(meta: ErrorRecord | null): ErrorRecord | null {
    const adapter = asRecord(meta?.driverAdapterError);
    return asRecord(adapter?.cause);
}

const TRANSACTION_ABORT_CODES = new Set(["P2034", "40001", "40P01"]);

/** Recognize confirmed transaction aborts from Prisma and PostgreSQL, including adapter causes. */
export function isRetryableTransactionAbort(error: unknown): boolean {
    const record = asRecord(error);
    const meta = asRecord(record?.meta);
    return [record, meta, adapterCause(meta)].some(
        (entry) =>
            typeof entry?.code === "string" &&
            TRANSACTION_ABORT_CODES.has(entry.code),
    );
}

function foreignKeyNames(meta: ErrorRecord): string[] {
    const cause = adapterCause(meta);
    // The adapter nests the constraint under driverAdapterError.cause; the classic engine used flat keys.
    return [
        ...constraintNames(meta.constraint),
        ...constraintNames(cause?.constraint),
        ...stringNames(meta.field_name),
        ...stringNames(meta.fieldName),
        ...stringNames(meta.target),
    ];
}

/** Return whether an unknown value carries the requested Prisma error code. */
export function hasErrorCode(error: unknown, code: string): boolean {
    const record = asRecord(error);
    return record?.code === code;
}

/**
 * Recognize query_canceled (57014) from pg, classic Prisma and adapter-pg.
 * ANN and coverage callers own timeout policy. The code alone cannot tell
 * a statement timeout from an explicit cancellation.
 */
export function isPostgresQueryCanceled(error: unknown): boolean {
    const code = "57014";
    if (hasErrorCode(error, code)) return true;
    const meta = asRecord(asRecord(error)?.meta);
    return hasErrorCode(meta, code) || hasErrorCode(adapterCause(meta), code);
}

/** Return whether a P2003 identifies the requested foreign-key constraint. */
export function isForeignKeyViolationOn(
    error: unknown,
    constraint: string,
): boolean {
    if (!hasErrorCode(error, "P2003")) return false;
    const meta = asRecord(asRecord(error)?.meta);
    const names = meta ? foreignKeyNames(meta) : [];
    if (names.length === 0) return false;
    return names.some(
        (name) =>
            name === constraint ||
            name.includes(constraint) ||
            constraint.includes(name),
    );
}
