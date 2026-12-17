import { redactSecrets } from "./redactSecrets";
import { errorStackFrames } from "./errorStack";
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

const diagnosticKeys = [
    "modelName",
    "target",
    "constraint",
    "field_name",
    "column",
    "table",
    "cause",
];

// PostgreSQL echoes unescaped values. On one line, mask through the last matching quote.
// A value left open at a line break runs through the last matching quote in the message.
const literalQuote = /"|(?<!\p{L})'|'(?!\p{L})/gu;

function maskLine(line: string) {
    let cursor = 0;
    const spans = new Map<string, { start: number; last: number }>();
    for (const match of line.matchAll(literalQuote)) {
        const span = spans.get(match[0]);
        if (span) span.last = match.index;
        else spans.set(match[0], { start: match.index, last: match.index });
    }
    let result = "";
    for (const [quote, { start, last }] of spans) {
        if (start >= cursor) {
            result += line.slice(cursor, start) + quote + "[value]" + quote;
            if (last === start) return { result, open: quote };
        }
        cursor = Math.max(cursor, last + 1);
    }
    return { result: result + line.slice(cursor), open: "" };
}

function maskLiterals(input: string) {
    const capped = input.slice(0, 4000);
    const message = capped.replace(/\r\n/g, "\n");
    // A truncated message cannot establish the end of a multiline value.
    const last = new Map<string, number>();
    if (input.length === capped.length) {
        for (const match of message.matchAll(literalQuote)) {
            last.set(match[0], match.index);
        }
    }
    const parts: string[] = [];
    for (let start = 0; start < message.length;) {
        const end = message.indexOf("\n", start);
        const line = message.slice(start, end < 0 ? undefined : end);
        const { result, open } = maskLine(line);
        parts.push(result);
        if (end < 0) break;
        if (open) {
            const close = last.get(open);
            if (close === undefined || close <= end) break;
            start = close + 1;
        } else {
            parts.push("\n");
            start = end + 1;
        }
    }
    return parts.join("");
}

function diagnosticMeta(meta: ErrorRecord | null) {
    const result: Record<string, string | string[]> = {};
    for (const key of diagnosticKeys) {
        const value = meta?.[key];
        if (typeof value === "string")
            result[key] = redactSecrets(maskLiterals(value)).slice(0, 200);
        else if (
            Array.isArray(value) &&
            value.every((item) => typeof item === "string")
        )
            result[key] = value.map((item) =>
                redactSecrets(maskLiterals(item)).slice(0, 200),
            );
    }
    return Object.keys(result).length ? result : undefined;
}

/** Remove Prisma's invocation and argument rendering before logging the reason. */
export function prismaLogMessage(input: string): string {
    const message = maskLiterals(input);
    const invocation = /Invalid `[^`\n]+` invocation(?: in)?:?/i.exec(message);
    let reason = message;
    if (invocation) {
        const body = message
            .slice(invocation.index + invocation[0].length)
            .trim();
        const end = body.lastIndexOf("}");
        reason =
            end >= 0
                ? body.slice(end + 1).replace(/^\s*\)/, "")
                : (body.split(/\r?\n[ \t]*\r?\n/).at(-1) ?? "");
        if (reason.includes("{") || reason.includes("}")) reason = "";
        const frame = /^[ \t]*→[ \t]*\d+[ \t]+.*$/m.exec(reason);
        if (frame) reason = reason.slice(frame.index + frame[0].length);
    }
    return redactSecrets(reason).replace(/\s+/g, " ").trim().slice(0, 500);
}

/** Structured server diagnostics only. Use prismaErrorSummary for public errors. */
export function prismaErrorDiagnostics(error: unknown) {
    const summary = prismaErrorSummary(error);
    const record = asRecord(error);
    if (!summary || !record) return null;
    const message = prismaLogMessage(
        typeof record.message === "string" ? record.message : "",
    );
    const stack = errorStackFrames(record.stack, record);
    const meta = diagnosticMeta(asRecord(record.meta));
    return {
        ...summary,
        message,
        ...(stack ? { stack } : {}),
        ...(meta ? { meta } : {}),
    };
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
