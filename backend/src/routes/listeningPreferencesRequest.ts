import { z } from "zod";
import type { ListeningPreferencesInput } from "../services/listenerTaste/listeningPreferences";
import type {
    ArtistCursor,
    GenreCursor,
    PickerQuery,
} from "../services/listenerTaste/pickerPages";
import {
    MAX_GENRE_LENGTH,
    MAX_PREFERRED_ARTISTS,
    MAX_PREFERRED_GENRES,
} from "../services/listenerTaste/tastePolicy";

/**
 * Pure request validation for `/api/listening-preferences`. No database and no
 * Express: each parser takes untrusted input and returns typed values or the
 * client-safe reason for a 400 response.
 */

const DEFAULT_PAGE_SIZE = 30;
const MAX_PAGE_SIZE = 50;
const MAX_CURSOR_LENGTH = 2_000;

/** Parsed request values or a client-safe 400 message. */
export type RequestResult<T> =
    { ok: true; value: T } | { ok: false; error: string };

// PostgreSQL text cannot hold NUL, so reject it before it reaches a query.
const textSchema = z.string().refine((value) => !value.includes("\0"));
const idSchema = textSchema.pipe(z.string().trim().min(1).max(64));
const artistChoiceSchema = z.union([
    z.strictObject({ artistId: idSchema }),
    z.strictObject({ preferenceId: idSchema }),
]);
const choicesSchema = z.strictObject({
    artists: z.array(artistChoiceSchema).default([]),
    genres: z
        .array(textSchema.pipe(z.string().trim().min(1).max(MAX_GENRE_LENGTH)))
        .default([]),
});

/** Validate the choices sent to save or preview. */
export function parseListeningChoices(
    body: unknown,
): RequestResult<ListeningPreferencesInput> {
    const parsed = choicesSchema.safeParse(body);
    if (!parsed.success) return { ok: false, error: "Invalid request body" };
    const { artists, genres } = parsed.data;
    if (artists.length + genres.length === 0) {
        return { ok: false, error: "Choose at least one artist or genre" };
    }
    if (artists.length > MAX_PREFERRED_ARTISTS) {
        return {
            ok: false,
            error: `Choose at most ${MAX_PREFERRED_ARTISTS} artists`,
        };
    }
    if (genres.length > MAX_PREFERRED_GENRES) {
        return {
            ok: false,
            error: `Choose at most ${MAX_PREFERRED_GENRES} genres`,
        };
    }
    return { ok: true, value: { artists, genres } };
}

const pickerQuerySchema = z.object({
    q: textSchema.pipe(z.string().trim().max(100)).default(""),
    limit: z
        .string()
        .regex(/^\d{1,3}$/)
        .transform(Number)
        .pipe(z.number().int().min(1).max(MAX_PAGE_SIZE))
        .default(DEFAULT_PAGE_SIZE),
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
});
const artistCursorSchema = z.strictObject({
    local: z.boolean(),
    name: textSchema,
    id: idSchema,
});
const genreCursorSchema = z.strictObject({
    local: z.boolean(),
    weight: z.number(),
    genre: z.string().min(1),
});

/** Encode a page position as an opaque URL-safe token. */
export function encodePickerCursor(
    cursor: ArtistCursor | GenreCursor | null,
): string | null {
    if (!cursor) return null;
    return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeCursor<Cursor>(
    token: string,
    schema: z.ZodType<Cursor>,
): Cursor | null {
    try {
        const value: unknown = JSON.parse(
            Buffer.from(token, "base64url").toString("utf8"),
        );
        const parsed = schema.safeParse(value);
        return parsed.success ? parsed.data : null;
    } catch {
        return null;
    }
}

function parsePickerQuery<Cursor>(
    query: unknown,
    schema: z.ZodType<Cursor>,
): RequestResult<PickerQuery<Cursor>> {
    const parsed = pickerQuerySchema.safeParse(query);
    if (!parsed.success) return { ok: false, error: "Invalid request query" };
    const { q, limit, cursor: token } = parsed.data;
    const cursor = token === undefined ? null : decodeCursor(token, schema);
    if (token !== undefined && cursor === null) {
        return { ok: false, error: "Invalid cursor" };
    }
    return { ok: true, value: { q, limit, cursor } };
}

/** Validate an artist picker query. */
export const parseArtistPickerQuery = (query: unknown) =>
    parsePickerQuery<ArtistCursor>(query, artistCursorSchema);

/** Validate a genre picker query. */
export const parseGenrePickerQuery = (query: unknown) =>
    parsePickerQuery<GenreCursor>(query, genreCursorSchema);
