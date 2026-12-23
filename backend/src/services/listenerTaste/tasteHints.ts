/**
 * Reads a listener's saved taste as initial recommendation hints and turns
 * hints into playable track ids. Read-only: it never writes plays, likes,
 * follows or playlists, and it never contacts a provider.
 *
 * WARNING: Do not feed these hints to Discover Weekly or to any other path
 * that can acquire music.
 */
import { Prisma } from "@prisma/client";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import {
    notDislikedSql,
    trackPlayableNowSql,
} from "../../utils/libraryRadioPredicates";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
    trackPlayableNowWhere,
} from "../../utils/librarySorting";
import {
    selectGenreIds,
    type RadioSelectionClient,
} from "../libraryRadioGenreCandidates";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { sampleUniform } from "../artistSlotAllocation";
import { loadArtistsForSavedRows } from "./playableArtists";
import {
    resolveSavedArtists,
    TASTE_HISTORY_LIMIT,
    tasteHintWeight,
} from "./tastePolicy";
import { composeTasteSelection, type TasteCandidate } from "./tasteSelection";

/** Tracks read for all chosen artists together. */
const MAX_ARTIST_CANDIDATES = 5_000;
/** Genre pools read per selection. Each one scans the tag columns. */
const MAX_GENRE_LANES = 6;
/** Candidates kept per lane, as a multiple of the requested size. */
const LANE_DEPTH = 2;

/** The choices that steer a selection. */
export interface TasteChoices {
    artistIds: string[];
    genres: string[];
}

/** Saved choices and how strongly they should steer recommendations. */
export interface TasteHints extends TasteChoices {
    /** 1 with no history, falling linearly to 0 at 50 distinct played tracks. */
    weight: number;
}

async function countDistinctPlayedTracks(
    client: RadioSelectionClient,
    userId: string,
): Promise<number> {
    const rows = await client.play.groupBy({
        by: ["trackId", "trackTidalId", "trackYtMusicId"],
        where: {
            userId,
            OR: [
                { trackId: { not: null } },
                { trackTidalId: { not: null } },
                { trackYtMusicId: { not: null } },
            ],
        },
        orderBy: [
            { trackId: "asc" },
            { trackTidalId: "asc" },
            { trackYtMusicId: "asc" },
        ],
        take: TASTE_HISTORY_LIMIT,
    });
    return rows.length;
}

/** Load the listener's playable saved choices and their current weight. */
export async function loadTasteHints(
    userId: string,
    client: RadioSelectionClient = prisma,
): Promise<TasteHints> {
    const [rows, genres, played] = await Promise.all([
        client.listenerArtistPreference.findMany({
            where: { userId },
            orderBy: { position: "asc" },
        }),
        client.listenerGenrePreference.findMany({
            where: { userId },
            orderBy: { position: "asc" },
            select: { genre: true },
        }),
        countDistinctPlayedTracks(client, userId),
    ]);
    const playable = await loadArtistsForSavedRows(client, rows);
    return {
        artistIds: resolveSavedArtists(rows, playable).flatMap(({ artist }) =>
            artist ? [artist.id] : [],
        ),
        genres: genres.map((row) => row.genre),
        weight: tasteHintWeight(played),
    };
}

/** Visible tracks that can start playing now, from peers too unless excluded. */
export function selectableTrackWhere(
    includePeers = config.features.federation,
): Prisma.TrackWhereInput {
    return {
        ...TRACK_VISIBLE_WHERE,
        AND: [...TRACK_BROWSE_WHERE.AND, trackPlayableNowWhere(includePeers)],
    };
}

async function loadArtistLanes(
    client: RadioSelectionClient,
    artistIds: string[],
    includePeers: boolean,
): Promise<string[][]> {
    if (artistIds.length === 0) return [];
    const rows = await client.track.findMany({
        where: {
            ...selectableTrackWhere(includePeers),
            album: {
                ...TRACK_VISIBLE_WHERE.album,
                artistId: { in: artistIds },
            },
        },
        select: { id: true, album: { select: { artistId: true } } },
        orderBy: { random: "asc" },
        take: MAX_ARTIST_CANDIDATES,
    });
    const lanes = new Map<string, string[]>();
    for (const row of rows) {
        const lane = lanes.get(row.album.artistId) ?? [];
        lane.push(row.id);
        lanes.set(row.album.artistId, lane);
    }
    return [...lanes.values()];
}

async function loadGenreLanes(
    client: RadioSelectionClient,
    userId: string,
    genres: string[],
    limit: number,
    includePeers: boolean,
): Promise<string[][]> {
    const eligible = Prisma.sql`${trackPlayableNowSql(includePeers)}
        AND ${notDislikedSql(userId)}`;
    const lanes: string[][] = [];
    // One at a time: each read scans the library and can share a transaction.
    for (const genre of sampleUniform(genres, MAX_GENRE_LANES)) {
        lanes.push(await selectGenreIds(client, genre, limit, eligible));
    }
    return lanes;
}

/** Drop tracks the listener dislikes or cannot play now, and attach artist ids. */
async function loadAllowedCandidates(
    client: RadioSelectionClient,
    userId: string,
    trackIds: string[],
): Promise<Map<string, TasteCandidate>> {
    const ids = [...new Set(trackIds)];
    if (ids.length === 0) return new Map();
    const [rows, scores] = await Promise.all([
        client.track.findMany({
            where: {
                ...selectableTrackWhere(),
                id: { in: ids },
            },
            select: { id: true, album: { select: { artistId: true } } },
        }),
        buildTrackPreferenceScoreMapForUser(userId, ids, client),
    ]);
    return new Map(
        rows
            .filter((row) => (scores.get(row.id) ?? 0) >= 0)
            .map((row) => [
                row.id,
                { id: row.id, artistId: row.album.artistId },
            ]),
    );
}

/** Inputs for {@link selectTasteTrackIds}. */
export interface TasteTrackSelection {
    userId: string;
    choices: TasteChoices;
    limit: number;
    /** Share reserved for the choices. Pass the hint weight. Defaults to 1. */
    weight?: number;
    /** Neutral track ids that fill the remaining share. */
    fillerIds?: string[];
    /** Take the choices from local files only. */
    localOnly?: boolean;
}

/**
 * Select at most `limit` track ids that can play now. Disliked tracks and
 * tracks of an offline peer never appear, filler included, and one artist
 * cannot exceed the configured share. Without filler, choices that have no allowed track select nothing.
 */
export async function selectTasteTrackIds(
    selection: TasteTrackSelection,
    client: RadioSelectionClient = prisma,
): Promise<string[]> {
    const { userId, choices, limit, weight = 1, fillerIds = [] } = selection;
    const includePeers =
        config.features.federation && selection.localOnly !== true;
    const artistLanes = await loadArtistLanes(
        client,
        choices.artistIds,
        includePeers,
    );
    const genreLanes = await loadGenreLanes(
        client,
        userId,
        choices.genres,
        limit,
        includePeers,
    );
    const lanes = [...artistLanes, ...genreLanes].map((lane) =>
        sampleUniform(lane, limit * LANE_DEPTH),
    );
    const allowed = await loadAllowedCandidates(client, userId, [
        ...lanes.flat(),
        ...fillerIds,
    ]);
    const pick = (ids: string[]) => ids.flatMap((id) => allowed.get(id) ?? []);
    return composeTasteSelection({
        lanes: lanes.map(pick),
        filler: pick(fillerIds),
        limit,
        hintShare: weight,
        artistShareCeiling: config.generationDiversity.shareCeiling,
    });
}
