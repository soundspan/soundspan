/**
 * Completes the identities of station candidates. Copies can be joined through
 * a row outside the pool, such as a removed track, so the stored links are
 * followed in the database.
 */
import { prisma } from "../../utils/db";
import {
    groupByRecording,
    identityValues,
    mappingIdentityKeys,
    trackIdentityKeys,
} from "./recordingIdentity";
import { trackIdentitySelect } from "./stationHistory";
import type { StationCandidate } from "./stationTypes";

/** Links followed from a candidate to another copy of its recording. */
const MAX_LINK_ROUNDS = 3;
/** Identities looked up by one query. */
const LINK_BATCH_SIZE = 1_000;

/** One stored row and the identities it joins. */
interface LinkedRow {
    keys: string[];
}

/** Tracks and mappings that carry any of the given identities. */
async function loadLinkedRows(keys: readonly string[]): Promise<LinkedRow[]> {
    const trackIds = identityValues(keys, "track");
    const [tracks, mappings] = await Promise.all([
        prisma.track.findMany({
            where: {
                OR: [
                    { id: { in: trackIds } },
                    { dedupOfTrackId: { in: trackIds } },
                    { recordingMbid: { in: identityValues(keys, "mbid") } },
                    { audioHash: { in: identityValues(keys, "hash") } },
                ],
            },
            select: trackIdentitySelect,
        }),
        prisma.trackMapping.findMany({
            where: {
                stale: false,
                OR: [
                    { trackId: { in: trackIds } },
                    { trackTidalId: { in: identityValues(keys, "tidal") } },
                    { trackYtMusicId: { in: identityValues(keys, "youtube") } },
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

/** Resolves the recordings of one request. */
export interface RecordingResolver {
    /** Give each candidate every known identity of its recording. */
    resolve: (
        candidates: readonly StationCandidate[],
    ) => Promise<StationCandidate[]>;
}

/**
 * Create the resolver of one request. It remembers what it read, so a later
 * page only looks up identities that are new.
 */
export function createRecordingResolver(): RecordingResolver {
    const links: LinkedRow[] = [];
    const queried = new Set<string>();

    const takeUnqueried = (rows: readonly LinkedRow[]): string[] => {
        const keys = [...new Set(rows.flatMap((row) => row.keys))].filter(
            (key) => !queried.has(key),
        );
        for (const key of keys) queried.add(key);
        return keys;
    };
    const follow = async (candidates: readonly StationCandidate[]) => {
        let found: readonly LinkedRow[] = candidates;
        for (let round = 0; round < MAX_LINK_ROUNDS; round += 1) {
            const open = takeUnqueried(found);
            if (open.length === 0) return;
            const rows: LinkedRow[] = [];
            for (let at = 0; at < open.length; at += LINK_BATCH_SIZE) {
                const batch = open.slice(at, at + LINK_BATCH_SIZE);
                rows.push(...(await loadLinkedRows(batch)));
            }
            links.push(...rows);
            found = rows;
        }
    };
    return {
        async resolve(candidates) {
            await follow(candidates);
            const groups = groupByRecording<LinkedRow>([
                ...candidates,
                ...links,
            ]);
            const complete = new Map<string, string[]>();
            for (const group of groups) {
                const keys = [...new Set(group.flatMap((row) => row.keys))];
                for (const key of keys) complete.set(key, keys);
            }
            return candidates.map((candidate) => ({
                ...candidate,
                keys: complete.get(candidate.keys[0]) ?? candidate.keys,
            }));
        },
    };
}
