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

/** Keep the rows that match the schema and drop the rest. */
export function parseRows<Row>(rows: unknown[], schema: z.ZodType<Row>): Row[] {
    return rows.flatMap((row) => {
        const parsed = schema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
    });
}
