/**
 * Finds disliked recordings. Read-only and always scoped to one listener.
 */
import { prisma } from "../../utils/db";
import { buildTrackPreferenceScoreMapForUser } from "../libraryTrackPreferences";
import { TRACK_DISLIKE_ENTITY_TYPE } from "../trackPreference";
import {
    groupByRecording,
    mappingIdentityKeys,
    trackIdentityKeys,
} from "./recordingIdentity";
import { trackIdentitySelect } from "./stationHistory";
import type { StationCandidate } from "./stationTypes";

/** Newest dislikes that the pool queries leave out before the exact check. */
const MAX_PREFILTERED_DISLIKES = 5_000;
/** Links followed from a candidate to another copy of its recording. */
const MAX_LINK_ROUNDS = 3;
/** Identities looked up by one query. */
const LINK_BATCH_SIZE = 1_000;

/** Rows known to hold one recording. */
interface LinkedRow {
    keys: string[];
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

/** Values of one identity kind. */
const valuesOf = (keys: readonly string[], kind: string): string[] =>
    keys
        .filter((key) => key.startsWith(`${kind}:`))
        .map((key) => key.slice(kind.length + 1));

/** Tracks and mappings that carry any of the given identities. */
async function loadLinkedRows(keys: readonly string[]): Promise<LinkedRow[]> {
    const trackIds = valuesOf(keys, "track");
    const [tracks, mappings] = await Promise.all([
        prisma.track.findMany({
            where: {
                OR: [
                    { id: { in: trackIds } },
                    { dedupOfTrackId: { in: trackIds } },
                    { recordingMbid: { in: valuesOf(keys, "mbid") } },
                    { audioHash: { in: valuesOf(keys, "hash") } },
                ],
            },
            select: trackIdentitySelect,
        }),
        prisma.trackMapping.findMany({
            where: {
                stale: false,
                OR: [
                    { trackId: { in: trackIds } },
                    { trackTidalId: { in: valuesOf(keys, "tidal") } },
                    { trackYtMusicId: { in: valuesOf(keys, "youtube") } },
                ],
            },
            select: { trackId: true, trackTidalId: true, trackYtMusicId: true },
        }),
    ]);
    return [
        ...tracks.map((track) => ({ keys: trackIdentityKeys(track) })),
        ...mappings.map((mapping) => ({ keys: mappingIdentityKeys(mapping) })),
    ];
}

/** Follow stored links from the candidates until no new identity appears. */
async function followLinks(
    candidates: readonly StationCandidate[],
): Promise<LinkedRow[]> {
    const rows: LinkedRow[] = candidates.map(({ keys }) => ({ keys }));
    const known = new Set(rows.flatMap(({ keys }) => keys));
    let open = [...known];
    for (
        let round = 0;
        round < MAX_LINK_ROUNDS && open.length > 0;
        round += 1
    ) {
        const found: LinkedRow[] = [];
        for (let start = 0; start < open.length; start += LINK_BATCH_SIZE) {
            const batch = open.slice(start, start + LINK_BATCH_SIZE);
            found.push(...(await loadLinkedRows(batch)));
        }
        rows.push(...found);
        open = [...new Set(found.flatMap(({ keys }) => keys))].filter(
            (key) => !known.has(key),
        );
        for (const key of open) known.add(key);
    }
    return rows;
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
    const rows = await followLinks(candidates);
    const trackIds = valuesOf(
        rows.flatMap(({ keys }) => keys),
        "track",
    );
    const disliked = await dislikedAmong(userId, [...new Set(trackIds)]);
    const recordings = groupByRecording(rows).map((copies) =>
        copies.flatMap(({ keys }) => keys),
    );
    return new Set(
        recordings
            .filter((keys) =>
                valuesOf(keys, "track").some((id) => disliked.has(id)),
            )
            .flat(),
    );
}
