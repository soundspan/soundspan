import { z } from "zod";

/** Text that a provider may leave out, send as null or send blank. */
export const optionalText = z
    .string()
    .trim()
    .nullish()
    .transform((value) => value || null)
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
