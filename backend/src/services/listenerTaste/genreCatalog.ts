/**
 * Lists every genre the genre station predicates can match: track tags,
 * analyzer genres, and artist genres from metadata and listener edits.
 */
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../../utils/db";
import {
    LOCAL_TRACK_SQL,
    TRACK_BROWSE_SQL,
    VISIBLE_TRACK_SQL,
} from "../../utils/libraryRadioPredicates";
import { LIBRARY_SURFACE_ALBUM_LOCATIONS } from "../../utils/librarySorting";
import { escapeLikePattern } from "../../utils/likePattern";
import type { CatalogGenre, GenreCursor, PickerQuery } from "./pickerPages";
import { MAX_GENRE_LENGTH, normalizeGenre } from "./tastePolicy";

/** The characters that JavaScript `trim` removes, so both sides agree. */
const TRIMMED_CHARACTERS =
    " \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

const catalogSchema: z.ZodType<CatalogGenre[]> = z.array(
    z.object({
        genre: z.string().min(1),
        label: z.string().min(1),
        local: z.boolean(),
        weight: z.number(),
    }),
);

const jsonGenres = (column: Prisma.Sql) => Prisma.sql`
    jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(${column}::jsonb) = 'array'
             THEN ${column}::jsonb ELSE '[]'::jsonb END
    )`;

/** Which catalog rows to read. */
interface CatalogSelection {
    /** Predicate over the trimmed tag column `label`. */
    label: Prisma.Sql;
    /** Predicate over the grouped columns `local`, `weight` and `genre`. */
    position: Prisma.Sql;
    limit: number;
}

/**
 * Builds the genre catalog query. Spellings that differ only by case share one
 * row and keep the most used spelling as the label. Local genres sort first.
 * Three kinds of tag are left out: artist names used as tags, as in the library
 * genre list, tags longer than a listener can save, and the marks of
 * `utils/moodTagMarkers.ts`, which start with an underscore.
 */
export function buildGenreCatalogQuery({
    label,
    position,
    limit,
}: CatalogSelection): Prisma.Sql {
    return Prisma.sql`
        WITH visible AS (
            SELECT a."artistId", t."lastfmTags", t."essentiaGenres",
                   ${LOCAL_TRACK_SQL} AS is_local
            FROM "Track" t
            JOIN "Album" a ON a.id = t."albumId"
            WHERE ${VISIBLE_TRACK_SQL}
              AND ${TRACK_BROWSE_SQL}
              AND a.location IN (${Prisma.join([...LIBRARY_SURFACE_ALBUM_LOCATIONS])})
        ), artist_tracks AS (
            SELECT "artistId", COUNT(*) AS tracks, BOOL_OR(is_local) AS is_local
            FROM visible
            GROUP BY "artistId"
        ), tagged AS (
            SELECT tag.name, 1 AS tracks, v.is_local
            FROM visible v
            CROSS JOIN LATERAL unnest(v."lastfmTags" || v."essentiaGenres") AS tag(name)
            UNION ALL
            SELECT g.name, own.tracks, own.is_local
            FROM artist_tracks own
            JOIN "Artist" ar ON ar.id = own."artistId"
            CROSS JOIN LATERAL ${jsonGenres(Prisma.sql`ar.genres`)} AS g(name)
            UNION ALL
            SELECT ug.name, own.tracks, own.is_local
            FROM artist_tracks own
            JOIN "Artist" ar ON ar.id = own."artistId"
            CROSS JOIN LATERAL ${jsonGenres(Prisma.sql`ar."userGenres"`)} AS ug(name)
        ), trimmed AS (
            SELECT BTRIM(name, ${TRIMMED_CHARACTERS}) AS label, tracks, is_local
            FROM tagged
        ), spellings AS (
            SELECT label, SUM(tracks) AS tracks, BOOL_OR(is_local) AS is_local
            FROM trimmed
            WHERE label <> '' AND LENGTH(label) <= ${MAX_GENRE_LENGTH}
              AND LEFT(label, 1) <> '_'
              AND ${label}
            GROUP BY label
        ), genres AS (
            SELECT LOWER(label) AS genre,
                   (ARRAY_AGG(label ORDER BY tracks DESC, label))[1] AS label,
                   SUM(tracks)::float8 AS weight,
                   BOOL_OR(is_local) AS local
            FROM spellings
            GROUP BY LOWER(label)
        )
        SELECT genre, label, weight, local
        FROM genres
        WHERE ${position}
          AND NOT EXISTS (
                  SELECT 1 FROM "Artist" named WHERE LOWER(named.name) = genre
              )
          AND NOT EXISTS (
                  SELECT 1 FROM "Artist" named WHERE LOWER(named."normalizedName") = genre
              )
        ORDER BY local DESC, weight DESC, genre COLLATE "C" ASC
        LIMIT ${limit}
    `;
}

function afterGenre(cursor: GenreCursor | null): Prisma.Sql {
    if (!cursor) return Prisma.sql`TRUE`;
    const { local, weight, genre } = cursor;
    return Prisma.sql`(
        local < ${local}::boolean
        OR (local = ${local}::boolean AND (
            weight < ${weight}::float8
            OR (weight = ${weight}::float8 AND genre COLLATE "C" > ${genre}::text)
        ))
    )`;
}

async function readCatalog(selection: CatalogSelection) {
    return catalogSchema.parse(
        await prisma.$queryRaw(buildGenreCatalogQuery(selection)),
    );
}

/** Reads the genres after the cursor whose name contains the search text. */
export function searchCatalogGenres({
    q,
    limit,
    cursor,
}: PickerQuery<GenreCursor>): Promise<CatalogGenre[]> {
    const pattern = `%${escapeLikePattern(normalizeGenre(q))}%`;
    return readCatalog({
        label: Prisma.sql`LOWER(label) LIKE ${pattern} ESCAPE '\\'`,
        position: afterGenre(cursor),
        limit,
    });
}

/** Finds the given case-folded genres. An empty list reads nothing. */
export async function findCatalogGenres(
    genres: string[],
): Promise<CatalogGenre[]> {
    if (genres.length === 0) return [];
    return readCatalog({
        label: Prisma.sql`LOWER(label) IN (${Prisma.join(genres)})`,
        position: Prisma.sql`TRUE`,
        limit: genres.length,
    });
}
