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
import { loadVersionedLibraryValue } from "../libraryRadioCache";
import { compareGenres, type CatalogGenre } from "./pickerPages";
import { MAX_GENRE_LENGTH, normalizeGenre } from "./tastePolicy";

const MAX_CATALOG_GENRES = 20_000;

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

/**
 * Builds the genre catalog query. Spellings that differ only by case share one
 * row and keep the most used spelling as the label. Artist names used as tags
 * are left out, as in the library genre list. Local genres sort first.
 */
export function buildGenreCatalogQuery(): Prisma.Sql {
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
        ), spellings AS (
            SELECT TRIM(name) AS label, SUM(tracks) AS tracks, BOOL_OR(is_local) AS is_local
            FROM tagged
            WHERE TRIM(name) <> '' AND LENGTH(name) <= ${MAX_GENRE_LENGTH}
            GROUP BY TRIM(name)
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
        WHERE NOT EXISTS (
                  SELECT 1 FROM "Artist" named WHERE LOWER(named.name) = genre
              )
          AND NOT EXISTS (
                  SELECT 1 FROM "Artist" named WHERE LOWER(named."normalizedName") = genre
              )
        ORDER BY local DESC, weight DESC, genre ASC
        LIMIT ${MAX_CATALOG_GENRES}
    `;
}

function toCatalog(rows: readonly CatalogGenre[]): CatalogGenre[] {
    const byGenre = new Map<string, CatalogGenre>();
    for (const row of rows) {
        const genre = normalizeGenre(row.genre);
        if (genre && !byGenre.has(genre)) byGenre.set(genre, { ...row, genre });
    }
    return [...byGenre.values()].sort(compareGenres);
}

function isCatalog(value: unknown): value is CatalogGenre[] {
    return catalogSchema.safeParse(value).success;
}

/** Loads the genre catalog through the short-lived library radio cache. */
export function loadGenreCatalog(): Promise<CatalogGenre[]> {
    return loadVersionedLibraryValue(
        "library:genre-catalog",
        isCatalog,
        async () =>
            toCatalog(
                catalogSchema.parse(
                    await prisma.$queryRaw(buildGenreCatalogQuery()),
                ),
            ),
    );
}
