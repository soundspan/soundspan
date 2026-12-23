/**
 * Reads what the listener heard, already queued and disliked, as recording
 * identities. Read-only and always scoped to one listener.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { TRACK_DISLIKE_ENTITY_TYPE } from "../trackPreference";
import {
    providerIdentityKeys,
    trackIdentityKeys,
    trackKey,
} from "./recordingIdentity";
import { STATION_RECENT_WINDOW_MS } from "./stationRanker";
import type { StationCandidate, StationHistory } from "./stationTypes";

/** One queue item reported by the player. */
export interface StationTrackRef {
    source: "library" | "tidal" | "youtube";
    /** Track.id, the TIDAL track id or the YouTube video id. */
    id: string;
}

/** Plays read for the recent window. */
const MAX_RECENT_PLAYS = 500;
/** Newest dislikes that the pool queries leave out before the exact check. */
const MAX_PREFILTERED_DISLIKES = 5_000;

/** Identity columns of a library track. */
export const trackIdentitySelect = {
    id: true,
    dedupOfTrackId: true,
    recordingMbid: true,
    audioHash: true,
    mappings: {
        where: { stale: false },
        select: { trackTidalId: true, trackYtMusicId: true },
    },
} satisfies Prisma.TrackSelect;

const providerMappings = {
    where: { stale: false },
    select: { trackId: true },
} satisfies Prisma.TrackMappingFindManyArgs;

const idsFrom = (
    refs: readonly StationTrackRef[],
    source: StationTrackRef["source"],
): string[] => [
    ...new Set(refs.filter((ref) => ref.source === source).map(({ id }) => id)),
];

function loadServedTidal(ids: string[]) {
    if (ids.length === 0) return [];
    return prisma.trackTidal.findMany({
        where: { tidalId: { in: ids.map(Number) } },
        select: { id: true, tidalId: true, mappings: providerMappings },
    });
}

function loadServedYouTube(ids: string[]) {
    if (ids.length === 0) return [];
    return prisma.trackYtMusic.findMany({
        where: { videoId: { in: ids } },
        select: { id: true, videoId: true, mappings: providerMappings },
    });
}

function loadServedLibrary(ids: string[]) {
    if (ids.length === 0) return [];
    return prisma.track.findMany({
        where: { id: { in: ids } },
        select: trackIdentitySelect,
    });
}

/** Resolve queue items to recording identities, in the order given. */
async function loadServed(
    refs: readonly StationTrackRef[],
): Promise<string[][]> {
    const [library, tidal, youtube] = await Promise.all([
        loadServedLibrary(idsFrom(refs, "library")),
        loadServedTidal(idsFrom(refs, "tidal")),
        loadServedYouTube(idsFrom(refs, "youtube")),
    ]);
    const keys = new Map<string, string[]>([
        ...library.map(
            (row) => [`library:${row.id}`, trackIdentityKeys(row)] as const,
        ),
        ...tidal.map(
            (row) =>
                [
                    `tidal:${row.tidalId}`,
                    providerIdentityKeys("tidal", row),
                ] as const,
        ),
        ...youtube.map(
            (row) =>
                [
                    `youtube:${row.videoId}`,
                    providerIdentityKeys("youtube", row),
                ] as const,
        ),
    ]);
    return refs.flatMap((ref) => {
        const known = keys.get(`${ref.source}:${ref.id}`);
        return known ? [known] : [];
    });
}

async function loadRecentPlays(
    userId: string,
    since: Date,
): Promise<StationHistory["plays"]> {
    const plays = await prisma.play.findMany({
        where: { userId, playedAt: { gte: since } },
        orderBy: [{ playedAt: "desc" }, { id: "asc" }],
        take: MAX_RECENT_PLAYS,
        select: {
            playedAt: true,
            track: { select: trackIdentitySelect },
            trackTidal: { select: { id: true, mappings: providerMappings } },
            trackYtMusic: { select: { id: true, mappings: providerMappings } },
        },
    });
    return plays.map(({ playedAt, track, trackTidal, trackYtMusic }) => ({
        playedAt: playedAt.getTime(),
        keys: [
            ...(track ? trackIdentityKeys(track) : []),
            ...(trackTidal ? providerIdentityKeys("tidal", trackTidal) : []),
            ...(trackYtMusic
                ? providerIdentityKeys("youtube", trackYtMusic)
                : []),
        ],
    }));
}

/** Load what the station must not repeat yet. */
export async function loadStationHistory(
    userId: string,
    recentTracks: readonly StationTrackRef[],
    now: number,
): Promise<StationHistory> {
    const [served, plays] = await Promise.all([
        loadServed(recentTracks),
        loadRecentPlays(userId, new Date(now - STATION_RECENT_WINDOW_MS)),
    ]);
    return { served, plays };
}

/** Ids among `trackIds` whose latest signal is a dislike. */
async function dislikedAmong(
    userId: string,
    trackIds: string[],
): Promise<Set<string>> {
    const scores = await buildTrackPreferenceScoreMapForUser(userId, trackIds);
    return new Set(
        [...scores].flatMap(([id, score]) => (score < 0 ? [id] : [])),
    );
}

/**
 * The newest disliked track ids. Pool queries leave them out so that disliked
 * tracks do not use up a page. {@link loadDislikedKeys} makes the exact check.
 */
export async function loadDislikedTrackIds(userId: string): Promise<string[]> {
    const rows = await prisma.dislikedEntity.findMany({
        where: { userId, entityType: TRACK_DISLIKE_ENTITY_TYPE },
        orderBy: [{ dislikedAt: "desc" }, { id: "asc" }],
        take: MAX_PREFILTERED_DISLIKES,
        select: { entityId: true },
    });
    const ids = rows.map((row) => row.entityId);
    return [...(await dislikedAmong(userId, ids))];
}

/** Values of one identity kind among the candidates. */
function valuesOf(
    candidates: readonly StationCandidate[],
    prefix: string,
): string[] {
    const values = candidates.flatMap(({ keys }) =>
        keys
            .filter((key) => key.startsWith(prefix))
            .map((key) => key.slice(prefix.length)),
    );
    return [...new Set(values)];
}

/**
 * Identities of every disliked recording among the candidates. Copies outside
 * the pool count too: disliking a removed or hidden copy covers them all.
 */
export async function loadDislikedKeys(
    userId: string,
    candidates: readonly StationCandidate[],
): Promise<Set<string>> {
    if (candidates.length === 0) return new Set();
    const trackIds = valuesOf(candidates, trackKey(""));
    const copies = await prisma.track.findMany({
        where: {
            OR: [
                { id: { in: trackIds } },
                { dedupOfTrackId: { in: trackIds } },
                { recordingMbid: { in: valuesOf(candidates, "mbid:") } },
                { audioHash: { in: valuesOf(candidates, "hash:") } },
                {
                    mappings: {
                        some: {
                            stale: false,
                            OR: [
                                {
                                    trackTidalId: {
                                        in: valuesOf(candidates, "tidal:"),
                                    },
                                },
                                {
                                    trackYtMusicId: {
                                        in: valuesOf(candidates, "youtube:"),
                                    },
                                },
                            ],
                        },
                    },
                },
            ],
        },
        select: trackIdentitySelect,
    });
    const disliked = await dislikedAmong(
        userId,
        copies.map((copy) => copy.id),
    );
    return new Set(
        copies
            .filter((copy) => disliked.has(copy.id))
            .flatMap(trackIdentityKeys),
    );
}
