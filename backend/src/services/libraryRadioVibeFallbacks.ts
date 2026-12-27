/** Fills a vibe queue when too few songs sound like the source song. */
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { shuffleArray } from "../utils/shuffle";
import { sampleRadioPoolIds } from "./libraryRadioRandomSample";

const FALLBACK_QUERY_LIMIT = 400;

/** The source song of a vibe queue, as far as the fallbacks need it. */
interface VibeFallbackSource {
    trackId: string;
    artistId: string;
    genres: string[];
}

interface FallbackRequest {
    source: VibeFallbackSource;
    /** The source song and the songs that the queue already has. */
    usedIds: string[];
    limit: number;
    /** Songs that the queue still needs. */
    missing: number;
}

interface VibeFallback {
    label: string;
    /** Returns null when the source has nothing to search with. */
    load: (request: FallbackRequest) => Promise<string[] | null>;
}

async function loadArtistTrackIds(
    artistIds: string | { in: string[] },
    usedIds: string[],
): Promise<string[]> {
    const tracks = await prisma.track.findMany({
        where: {
            ...TRACK_VISIBLE_WHERE,
            ...TRACK_BROWSE_WHERE,
            album: { artistId: artistIds },
            id: { notIn: usedIds },
        },
        select: { id: true },
        orderBy: { id: "asc" },
        take: FALLBACK_QUERY_LIMIT,
    });
    return tracks.map((track) => track.id);
}

/** Songs of the library artists that Last.fm calls similar. */
async function loadSimilarArtistTrackIds({
    source,
    usedIds,
}: FallbackRequest): Promise<string[] | null> {
    const ownedArtists = await prisma.ownedAlbum.findMany({
        select: { artistId: true },
        distinct: ["artistId"],
        orderBy: { artistId: "asc" },
        take: FALLBACK_QUERY_LIMIT,
    });
    const libraryArtistIds = new Set(ownedArtists.map((o) => o.artistId));
    libraryArtistIds.delete(source.artistId);
    const similarArtists = await prisma.similarArtist.findMany({
        where: {
            fromArtistId: source.artistId,
            toArtistId: { in: [...libraryArtistIds] },
        },
        select: { toArtistId: true },
        orderBy: [{ weight: "desc" }, { toArtistId: "asc" }],
        take: 10,
    });
    if (similarArtists.length === 0) return null;
    return loadArtistTrackIds(
        { in: similarArtists.map((s) => s.toArtistId) },
        usedIds,
    );
}

/** Random songs with a genre of the source album, through `TrackGenre`. */
async function loadSameGenreTrackIds({
    source,
    usedIds,
    limit,
}: FallbackRequest): Promise<string[] | null> {
    if (source.genres.length === 0) return null;
    // `equals` would read _ and % as wildcards.
    const name = { in: source.genres, mode: "insensitive" } as const;
    return shuffleArray(
        await sampleRadioPoolIds(prisma, limit, {
            trackGenres: { some: { genre: { name } } },
            id: { notIn: usedIds },
        }),
    );
}

/** In this order, until the queue is long enough. */
const VIBE_FALLBACKS: readonly VibeFallback[] = [
    {
        label: "A (same artist)",
        load: ({ source, usedIds }) =>
            loadArtistTrackIds(source.artistId, usedIds),
    },
    { label: "B (similar artists)", load: loadSimilarArtistTrackIds },
    { label: "C (same genre)", load: loadSameGenreTrackIds },
    {
        label: "D (random)",
        load: async ({ usedIds, missing }) =>
            shuffleArray(
                await sampleRadioPoolIds(prisma, missing, {
                    id: { notIn: usedIds },
                }),
            ),
    },
];

/** Add songs behind the matches until the queue has `limit` songs. */
export async function fillVibeQueue(
    matchedIds: string[],
    source: VibeFallbackSource,
    limit: number,
): Promise<string[]> {
    let queueIds = matchedIds;
    for (const { label, load } of VIBE_FALLBACKS) {
        if (queueIds.length >= limit) break;
        const newIds = await load({
            source,
            usedIds: [source.trackId, ...queueIds],
            limit,
            missing: limit - queueIds.length,
        });
        if (!newIds) continue;
        queueIds = [...queueIds, ...newIds];
        logger.debug(
            `[Radio:vibe] Fallback ${label}: added ${newIds.length} tracks, total: ${queueIds.length}`,
        );
    }
    return queueIds;
}
