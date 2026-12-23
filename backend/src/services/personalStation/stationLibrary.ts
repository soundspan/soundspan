/**
 * Library reads for the station pool. Every query names the listener or the
 * eligible tracks. Nothing here goes through the shared radio cache.
 */
import { Prisma } from "@prisma/client";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import {
    loadTasteHints,
    selectableTrackWhere,
    selectTasteTrackIds,
} from "../listenerTaste/tasteHints";
import { trackIdentityKeys } from "./recordingIdentity";
import { resolveStationEnergy, stationArtistKey } from "./stationCandidates";
import { trackIdentitySelect } from "./stationHistory";
import type { StationCandidate, StationSourceMode } from "./stationTypes";

const stationTrackSelect = {
    ...trackIdentitySelect,
    origin: true,
    energy: true,
    arousal: true,
    bpm: true,
    moodAggressive: true,
    moodParty: true,
    moodRelaxed: true,
    moodAcoustic: true,
    analysisMode: true,
    analysisVersion: true,
    album: { select: { artist: { select: { name: true } } } },
} satisfies Prisma.TrackSelect;

/** Columns that a candidate needs. */
export type StationTrackRow = Prisma.TrackGetPayload<{
    select: typeof stationTrackSelect;
}>;
type Lane = StationCandidate["lane"];

/** Tracks one lane may read. */
export interface StationScope {
    userId: string;
    sources: StationSourceMode;
    /** Tracks the listener may hear at all, disliked ones left out. */
    allowed: Prisma.TrackWhereInput;
    /** Allowed tracks that were not served or played recently. */
    open: Prisma.TrackWhereInput;
}

/** Build the track predicates of one refill. */
export function createStationScope(input: {
    userId: string;
    sources: StationSourceMode;
    dislikedIds: string[];
    servedIds: string[];
    playedSince: Date;
}): StationScope {
    const { userId, sources, dislikedIds, servedIds, playedSince } = input;
    const allowed: Prisma.TrackWhereInput = {
        AND: [
            selectableTrackWhere(
                config.features.federation && sources === "ALL",
            ),
            { id: { notIn: dislikedIds } },
        ],
    };
    return {
        userId,
        sources,
        allowed,
        open: {
            AND: [
                allowed,
                { id: { notIn: servedIds } },
                {
                    plays: {
                        none: { userId, playedAt: { gte: playedSince } },
                    },
                },
            ],
        },
    };
}

function toCandidate(row: StationTrackRow, lane: Lane): StationCandidate {
    return {
        id: row.id,
        keys: trackIdentityKeys(row),
        artistKey: stationArtistKey(row.album.artist.name),
        source: row.origin === "LOCAL" ? "local" : "peer",
        lane,
        energy: resolveStationEnergy(row),
    };
}

async function loadByIds(
    ids: string[],
    where: Prisma.TrackWhereInput,
    lane: Lane,
): Promise<StationCandidate[]> {
    if (ids.length === 0) return [];
    const rows = await prisma.track.findMany({
        where: { AND: [where, { id: { in: ids } }] },
        select: stationTrackSelect,
    });
    return rows.map((row) => toCandidate(row, lane));
}

function readRandomRows(
    where: Prisma.TrackWhereInput,
    random: Prisma.FloatFilter,
    take: number,
    after: string | undefined,
): Promise<StationTrackRow[]> {
    return prisma.track.findMany({
        where: { AND: [where, { random }] },
        // The id breaks ties, so paging never skips a row.
        orderBy: [{ random: "asc" }, { id: "asc" }],
        ...(after === undefined ? {} : { cursor: { id: after }, skip: 1 }),
        take,
        select: stationTrackSelect,
    });
}

/**
 * Walk eligible tracks in the order of the indexed random key, from a random
 * point and once around. Stops after `maxPages` or when every row was read.
 */
export async function* randomTrackPages(
    where: Prisma.TrackWhereInput,
    page: { size: number; maxPages: number; lane: Lane },
    rng: () => number,
    readRows: typeof readRandomRows = readRandomRows,
): AsyncGenerator<StationCandidate[]> {
    const pivot = rng();
    const ranges: Prisma.FloatFilter[] = [{ gte: pivot }, { lt: pivot }];
    let pagesLeft = page.maxPages;
    for (const range of ranges) {
        let after: string | undefined;
        while (pagesLeft > 0) {
            const rows = await readRows(where, range, page.size, after);
            pagesLeft -= 1;
            if (rows.length > 0) {
                yield rows.map((row) => toCandidate(row, page.lane));
            }
            if (rows.length < page.size) break;
            after = rows[rows.length - 1].id;
        }
    }
}

/** Read one random sample of at most `take` tracks. */
async function sampleTracks(
    where: Prisma.TrackWhereInput,
    lane: Lane,
    take: number,
    rng: () => number,
): Promise<StationCandidate[]> {
    const found: StationCandidate[] = [];
    // Two pages cover a pivot near the end of the key range.
    const pages = randomTrackPages(
        where,
        { size: take, maxPages: 2, lane },
        rng,
    );
    for await (const rows of pages) {
        found.push(...rows);
        if (found.length >= take) break;
    }
    return found.slice(0, take);
}

type PlayedOrder = Pick<
    Prisma.PlayOrderByWithAggregationInput,
    "_count" | "_max"
>;

async function playedTrackIds(
    scope: StationScope,
    where: Prisma.TrackWhereInput,
    orderBy: PlayedOrder,
    take: number,
): Promise<string[]> {
    const rows = await prisma.play.groupBy({
        by: ["trackId"],
        where: {
            userId: scope.userId,
            trackId: { not: null },
            track: { is: where },
        },
        orderBy: [orderBy, { trackId: "asc" }],
        take,
    });
    return rows.flatMap((row) => (row.trackId === null ? [] : [row.trackId]));
}

/** Songs the listener liked. */
export function loadLikedLane(
    scope: StationScope,
    take: number,
    rng: () => number,
) {
    const { userId, open } = scope;
    return sampleTracks(
        { AND: [open, { likedBy: { some: { userId } } }] },
        "familiar",
        take,
        rng,
    );
}

/** Songs the listener plays most. */
export async function loadMostPlayedLane(scope: StationScope, take: number) {
    const ids = await playedTrackIds(
        scope,
        scope.open,
        { _count: { id: "desc" } },
        take,
    );
    return loadByIds(ids, scope.open, "familiar");
}

/** Songs the listener played last, including the recent window. */
export async function loadRecentLane(scope: StationScope, take: number) {
    const ids = await playedTrackIds(
        scope,
        scope.allowed,
        { _max: { playedAt: "desc" } },
        take,
    );
    return loadByIds(ids, scope.allowed, "familiar");
}

/** Songs the listener never played. */
export function loadUnplayedLane(
    scope: StationScope,
    take: number,
    rng: () => number,
) {
    const { userId, open } = scope;
    return sampleTracks(
        { AND: [open, { plays: { none: { userId } } }] },
        "fresh",
        take,
        rng,
    );
}

/** Songs the listener played least. */
export async function loadLeastPlayedLane(scope: StationScope, take: number) {
    const ids = await playedTrackIds(
        scope,
        scope.open,
        { _count: { id: "asc" } },
        take,
    );
    return loadByIds(ids, scope.open, "fresh");
}

/** Songs that match saved artists and genres. Fades out as history grows. */
export async function loadTasteLane(scope: StationScope, take: number) {
    const { userId, sources, open } = scope;
    const hints = await loadTasteHints(userId);
    const limit = Math.ceil(take * hints.weight);
    if (limit === 0 || hints.artistIds.length + hints.genres.length === 0) {
        return [];
    }
    const ids = await selectTasteTrackIds({
        userId,
        choices: hints,
        limit,
        localOnly: sources === "LIBRARY",
    });
    return loadByIds(ids, open, "familiar");
}
