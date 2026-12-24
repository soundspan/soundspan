import { z } from "zod";

/** Text that a provider may leave out, send as null or send blank. */
export const optionalText = z
    .string()
    .trim()
    .nullish()
    .transform((value) => value || null)
    .catch(null);

/**
 * The recording code of a song. Providers also send placeholders such as "N/A",
 * which would join unrelated songs and fail a whole match request.
 */
export const optionalIsrc = z
    .string()
    .transform((value) => value.replace(/[\s-]/g, "").toUpperCase())
    .pipe(z.string().regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/))
    .nullable()
    .catch(null);

/** A positive number that a provider may leave out or send as text. */
export const optionalCount = z.coerce
    .number()
    .positive()
    .nullable()
    .catch(null);

/** Release kind in lower case. */
export const releaseKind = optionalText.transform(
    (kind) => kind?.toLowerCase() ?? null,
);

/** Refuse a reply whose rows are all broken. It must not look like an empty one. */
export function requireUsable<Row>(rows: unknown[], usable: Row[]): Row[] {
    if (rows.length > 0 && usable.length === 0)
        throw new Error("The catalog sent no usable row");
    return usable;
}

/** Keep the rows that match the schema. Throws when none of them does. */
export function parseRows<Row>(rows: unknown[], schema: z.ZodType<Row>): Row[] {
    const parsed = rows.flatMap((row) => {
        const result = schema.safeParse(row);
        return result.success ? [result.data] : [];
    });
    return requireUsable(rows, parsed);
}
