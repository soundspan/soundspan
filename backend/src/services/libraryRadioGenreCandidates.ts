import { Prisma } from "@prisma/client";
import type { prisma } from "../utils/db";
import {
    TRACK_BROWSE_SQL,
    VISIBLE_TRACK_SQL,
} from "../utils/libraryRadioPredicates";
import { escapeLikePattern } from "../utils/likePattern";
import { logger as rootLogger } from "../utils/logger";

const logger = rootLogger.child("LibraryRadioGenreCandidates");

/** The shared client or a transaction that must observe its own reads. */
export type RadioSelectionClient = Prisma.TransactionClient | typeof prisma;

async function selectTrackLevelGenreIds(
    client: RadioSelectionClient,
    pattern: string,
    limit: number,
    eligible: Prisma.Sql,
) {
    const tracks = await client.$queryRaw<{ id: string }[]>`
        SELECT t.id
        FROM "Track" t
        WHERE ${VISIBLE_TRACK_SQL} AND ${TRACK_BROWSE_SQL} AND ${eligible} AND (
            EXISTS (
                SELECT 1 FROM unnest(t."lastfmTags") AS tag(name)
                WHERE LOWER(tag.name) LIKE ${pattern} ESCAPE '\\'
            )
            OR EXISTS (
                SELECT 1 FROM unnest(t."essentiaGenres") AS eg(name)
                WHERE LOWER(eg.name) LIKE ${pattern} ESCAPE '\\'
            )
        )
        ORDER BY random()
        LIMIT ${limit * 4}
    `;
    return tracks.map((track) => track.id);
}

async function selectArtistLevelGenreIds(
    client: RadioSelectionClient,
    pattern: string,
    limit: number,
    eligible: Prisma.Sql,
) {
    const tracks = await client.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT t.id, random() AS sort_key
        FROM "Artist" ar
        JOIN "Album" a ON a."artistId" = ar.id
        JOIN "Track" t ON t."albumId" = a.id
        WHERE ${VISIBLE_TRACK_SQL} AND ${TRACK_BROWSE_SQL} AND ${eligible} AND (
            (ar.genres IS NOT NULL AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(ar.genres::jsonb) AS g(genre)
                WHERE LOWER(g.genre) LIKE ${pattern} ESCAPE '\\'
            ))
            OR (ar."userGenres" IS NOT NULL AND EXISTS (
                SELECT 1 FROM jsonb_array_elements_text(ar."userGenres"::jsonb) AS ug(genre)
                WHERE LOWER(ug.genre) LIKE ${pattern} ESCAPE '\\'
            ))
        )
        ORDER BY sort_key
        LIMIT ${limit * 4}
    `;
    return tracks.map((track) => track.id);
}

/**
 * Selects genre candidates: track tags first, then artist genres when the tags
 * yield too few. `eligible` narrows both reads over the Track alias `t`, so the
 * tag result counts as enough only when its tracks are usable by the caller.
 * `isEnough` replaces the plain count that decides whether to read further.
 */
export async function selectGenreIds(
    client: RadioSelectionClient,
    value: string | undefined,
    limit: number,
    eligible: Prisma.Sql = Prisma.sql`TRUE`,
    isEnough: (trackIds: string[]) => boolean | Promise<boolean> = (ids) =>
        ids.length >= limit,
) {
    const genre = (value ?? "").toLowerCase();
    const pattern = `%${escapeLikePattern(genre)}%`;
    const trackLevelIds = await selectTrackLevelGenreIds(
        client,
        pattern,
        limit,
        eligible,
    );
    if (await isEnough(trackLevelIds)) return trackLevelIds;

    const artistLevelIds = await selectArtistLevelGenreIds(
        client,
        pattern,
        limit,
        eligible,
    );
    const ids = [...new Set([...trackLevelIds, ...artistLevelIds])];
    // A genre can be a private listener choice, so log only the pool size.
    logger.debug(`Found ${ids.length} genre station candidates`);
    return ids;
}
