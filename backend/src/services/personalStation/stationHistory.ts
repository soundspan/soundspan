/**
 * Reads what the listener heard and already queued, as recording identities.
 * Read-only and always scoped to one listener.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import {
    providerIdentityKeys,
    trackIdentityKeys,
    type ProviderIdentityRow,
    type TrackIdentityRow,
} from "./recordingIdentity";
import { STATION_RECENT_WINDOW_MS } from "./stationRanker";
import type { StationHistory } from "./stationTypes";

/** One queue item reported by the player. */
export interface StationTrackRef {
    source: "library" | "tidal" | "youtube";
    /** Track.id, the TIDAL track id or the YouTube video id. */
    id: string;
}

/** Plays read for the recent window. */
const MAX_RECENT_PLAYS = 500;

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
    select: { trackId: true, trackTidalId: true, trackYtMusicId: true },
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
    return matchServed(refs, { library, tidal, youtube });
}

/** Stored rows of the reported queue items. */
export interface ServedRows {
    library: readonly TrackIdentityRow[];
    tidal: readonly (ProviderIdentityRow & { tidalId: number })[];
    youtube: readonly (ProviderIdentityRow & { videoId: string })[];
}

/** Recording identities in the order of the queue. Unknown items are skipped. */
export function matchServed(
    refs: readonly StationTrackRef[],
    { library, tidal, youtube }: ServedRows,
): string[][] {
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
    return plays.map(toHeardPlay);
}

/** One stored play and the row that it names. */
export interface PlayRow {
    playedAt: Date;
    track: TrackIdentityRow | null;
    trackTidal: ProviderIdentityRow | null;
    trackYtMusic: ProviderIdentityRow | null;
}

/** Describe a play by its recording. A removed row leaves no identity. */
export function toHeardPlay({
    playedAt,
    track,
    trackTidal,
    trackYtMusic,
}: PlayRow): StationHistory["plays"][number] {
    return {
        playedAt: playedAt.getTime(),
        keys: [
            ...(track ? trackIdentityKeys(track) : []),
            ...(trackTidal ? providerIdentityKeys("tidal", trackTidal) : []),
            ...(trackYtMusic
                ? providerIdentityKeys("youtube", trackYtMusic)
                : []),
        ],
    };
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
