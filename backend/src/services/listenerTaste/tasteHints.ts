/**
 * Reads a listener's saved taste as initial recommendation hints and turns
 * hints into playable track ids. Read-only: it never writes plays, likes,
 * follows or playlists, and it never contacts a provider.
 *
 * WARNING: Do not feed these hints to Discover Weekly or to any other path
 * that can acquire music.
 */
import { Prisma } from "@prisma/client";
import pLimit from "p-limit";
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
import { sampleTrackIds } from "../libraryRadioRandomSample";
import { findDislikedTrackIds } from "../trackDislikes";
import { TRACK_DISLIKE_ENTITY_TYPE } from "../trackPreference";
import { loadArtistsForSavedRows } from "./playableArtists";
import { readSavedChoices } from "./savedChoices";
import {
    MAX_PREFERRED_ARTISTS,
    MAX_PREFERRED_GENRES,
    resolveSavedArtists,
    TASTE_HISTORY_LIMIT,
    tasteHintWeight,
} from "./tastePolicy";
import { composeTasteSelection, type TasteCandidate } from "./tasteSelection";

/** Artists sampled at the same time. */
const ARTIST_READ_CONCURRENCY = 4;
/** Genre pools normally read per selection. Each one scans the tag columns. */
const USUAL_GENRE_LANES = 6;
/** Dislikes excluded inside the artist query. PostgreSQL limits bound values. */
const MAX_EXCLUDED_DISLIKES = 30_000;
/** Tracks sampled per artist, as a multiple of the requested size. */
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
        by: ["recordedTrackKey"],
        where: { userId, recordedTrackKey: { not: null } },
        orderBy: { recordedTrackKey: "asc" },
        take: TASTE_HISTORY_LIMIT,
    });
    return rows.length;
}

/** Load the listener's playable saved choices and their current weight. */
export async function loadTasteHints(
    userId: string,
    client: RadioSelectionClient = prisma,
): Promise<TasteHints> {
    const { artists: rows, genres } = await readSavedChoices(client, userId);
    const played = await countDistinctPlayedTracks(client, userId);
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

/** Library track ids whose latest signal from the listener is a dislike. */
export async function loadDislikedTrackIds(
    client: RadioSelectionClient,
    userId: string,
): Promise<string[]> {
    const rows = await client.dislikedEntity.findMany({
        where: { userId, entityType: TRACK_DISLIKE_ENTITY_TYPE },
        select: { entityId: true },
        take: MAX_EXCLUDED_DISLIKES,
    });
    const ids = rows.map((row) => row.entityId);
    const scores = await buildTrackPreferenceScoreMapForUser(
        userId,
        ids,
        client,
    );
    return ids.filter((id) => (scores.get(id) ?? 0) < 0);
}

/** Whether the choices may come from peers. */
const includesPeers = ({ localOnly }: TasteTrackSelection): boolean =>
    config.features.federation && localOnly !== true;

/**
 * Sample each chosen artist on its own, so an artist with thousands of tracks
 * cannot crowd out one with a single track.
 */
async function loadArtistLanes(
    client: RadioSelectionClient,
    selection: TasteTrackSelection,
): Promise<string[][]> {
    const { userId, choices, limit } = selection;
    if (choices.artistIds.length === 0) return [];
    const disliked = await loadDislikedTrackIds(client, userId);
    const sampleArtist = (artistId: string) =>
        sampleTrackIds(
            client,
            {
                ...selectableTrackWhere(includesPeers(selection)),
                id: { notIn: disliked },
                album: { ...TRACK_VISIBLE_WHERE.album, artistId },
            },
            limit * LANE_DEPTH,
        );
    const slots = pLimit(ARTIST_READ_CONCURRENCY);
    return Promise.all(
        sampleUniform(choices.artistIds, MAX_PREFERRED_ARTISTS).map((id) =>
            slots(() => sampleArtist(id)),
        ),
    );
}

/** Drop tracks the listener dislikes or cannot play now, and attach artist ids. */
async function loadAllowedCandidates(
    client: RadioSelectionClient,
    userId: string,
    trackIds: string[],
): Promise<Map<string, TasteCandidate>> {
    const ids = [...new Set(trackIds)];
    if (ids.length === 0) return new Map();
    const [rows, disliked] = await Promise.all([
        client.track.findMany({
            where: {
                ...selectableTrackWhere(),
                id: { in: ids },
            },
            select: { id: true, album: { select: { artistId: true } } },
        }),
        findDislikedTrackIds(userId, ids, client),
    ]);
    return new Map(
        rows
            .filter((row) => !disliked.has(row.id))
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
 * Read the chosen genres in random order, one at a time: each read scans the
 * library and can share a transaction. The caller stops when it has enough.
 */
async function* readGenreLanes(
    client: RadioSelectionClient,
    selection: TasteTrackSelection,
): AsyncGenerator<TasteCandidate[]> {
    const { userId, choices, limit } = selection;
    const eligible = Prisma.sql`${trackPlayableNowSql(includesPeers(selection))}
        AND ${notDislikedSql(userId)}`;
    // Many tagged tracks by one artist fill only that artist's share.
    const fillsSelection = (lane: TasteCandidate[]) =>
        composeTasteSelection({
            lanes: [lane],
            filler: [],
            limit,
            hintShare: 1,
            artistShareCeiling: config.generationDiversity.shareCeiling,
        }).length >= limit;
    for (const genre of sampleUniform(choices.genres, MAX_PREFERRED_GENRES)) {
        const lane: TasteCandidate[] = [];
        const checked = new Set<string>();
        const addToLane = async (ids: string[]) => {
            const fresh = ids.filter((id) => !checked.has(id));
            for (const id of fresh) checked.add(id);
            const allowed = await loadAllowedCandidates(client, userId, fresh);
            lane.push(...allowed.values());
        };
        const isEnough = async (tagged: string[]) => {
            await addToLane(tagged);
            return fillsSelection(lane);
        };
        await addToLane(
            await selectGenreIds(client, genre, limit, eligible, isEnough),
        );
        yield lane;
    }
}

/**
 * Select at most `limit` track ids that can play now. Disliked tracks and
 * tracks of an offline peer never appear, filler included, and one artist
 * cannot exceed the configured share. Without filler, choices that have no
 * allowed track select nothing.
 */
export async function selectTasteTrackIds(
    selection: TasteTrackSelection,
    client: RadioSelectionClient = prisma,
): Promise<string[]> {
    const { userId, limit, weight = 1, fillerIds = [] } = selection;
    const artistLanes = await loadArtistLanes(client, selection);
    const allowed = await loadAllowedCandidates(client, userId, [
        ...artistLanes.flat(),
        ...fillerIds,
    ]);
    const pick = (ids: string[]) => ids.flatMap((id) => allowed.get(id) ?? []);
    const lanes = artistLanes.map(pick);
    const compose = (filler: TasteCandidate[]) =>
        composeTasteSelection({
            lanes,
            filler,
            limit,
            hintShare: weight,
            artistShareCeiling: config.generationDiversity.shareCeiling,
        });
    const isShort = () => compose([]).length < Math.ceil(limit * weight);
    let genresRead = 0;
    for await (const lane of readGenreLanes(client, selection)) {
        lanes.push(lane);
        genresRead += 1;
        if (genresRead >= USUAL_GENRE_LANES && !isShort()) break;
    }
    return compose(pick(fillerIds));
}
