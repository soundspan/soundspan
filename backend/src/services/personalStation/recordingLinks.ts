/**
 * Completes the identities of station candidates. Copies can be joined through
 * a row outside the pool, such as a removed track, so the stored links are
 * followed in the database.
 */
import { prisma } from "../../utils/db";
import { logger as rootLogger } from "../../utils/logger";
import {
    groupByRecording,
    identityValues,
    mappingIdentityKeys,
    trackIdentityKeys,
    type MappingIdentityRow,
    type TrackIdentityRow,
} from "./recordingIdentity";
import { trackIdentitySelect } from "./stationHistory";
import type { StationCandidate } from "./stationTypes";

const logger = rootLogger.child("PersonalStation");

/** Identities looked up by one query. */
const LINK_BATCH_SIZE = 1_000;

/** One stored row and the identities it joins. */
interface LinkedRow {
    keys: string[];
}

/** The identities that each stored row joins. */
export function toLinkedRows(
    tracks: readonly TrackIdentityRow[],
    mappings: readonly MappingIdentityRow[],
): LinkedRow[] {
    return [
        ...tracks.map((track) => ({ keys: trackIdentityKeys(track) })),
        ...mappings.map((mapping) => ({ keys: mappingIdentityKeys(mapping) })),
    ];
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
    return toLinkedRows(tracks, mappings);
}

/** Resolves the recordings of one request. */
export interface RecordingResolver {
    /**
     * Give each candidate every known identity of its recording. Candidates
     * whose links could not be followed to the end are left out, because a
     * disliked or played copy could be among the rest.
     */
    resolve: (
        candidates: readonly StationCandidate[],
    ) => Promise<StationCandidate[]>;
}

/** Work that one request may spend on links. */
export interface LinkBudget {
    /** Links followed from a candidate. */
    rounds: number;
    /** Identities looked up in total. */
    identities: number;
}

const DEFAULT_BUDGET: LinkBudget = { rounds: 12, identities: 20_000 };

function unionByKey(rows: readonly LinkedRow[]): Map<string, string[]> {
    const complete = new Map<string, string[]>();
    for (const group of groupByRecording(rows)) {
        const keys = [...new Set(group.flatMap((row) => row.keys))];
        for (const key of keys) complete.set(key, keys);
    }
    return complete;
}

/**
 * Create the resolver of one request. It remembers what it read, so a later
 * page only looks up identities that are new.
 */
export function createRecordingResolver(
    budget: LinkBudget = DEFAULT_BUDGET,
    loadRows: typeof loadLinkedRows = loadLinkedRows,
): RecordingResolver {
    const links: LinkedRow[] = [];
    const queried = new Set<string>();

    const unqueried = (rows: readonly LinkedRow[]): string[] => [
        ...new Set(
            rows.flatMap(({ keys }) => keys.filter((key) => !queried.has(key))),
        ),
    ];
    const loadInBatches = async (keys: readonly string[]) => {
        const rows: LinkedRow[] = [];
        for (let at = 0; at < keys.length; at += LINK_BATCH_SIZE) {
            const batch = keys.slice(at, at + LINK_BATCH_SIZE);
            rows.push(...(await loadRows(batch)));
            for (const key of batch) queried.add(key);
        }
        return rows;
    };
    /** Follow links until nothing new appears or the budget runs out. */
    const follow = async (candidates: readonly StationCandidate[]) => {
        let open = unqueried(candidates);
        for (let round = 0; round < budget.rounds; round += 1) {
            const affordable = open.slice(0, budget.identities - queried.size);
            if (affordable.length === 0) return;
            const rows = await loadInBatches(affordable);
            links.push(...rows);
            open = unqueried(rows);
        }
    };
    return {
        async resolve(candidates) {
            await follow(candidates);
            const complete = unionByKey([...candidates, ...links]);
            const resolved = candidates.flatMap((candidate) => {
                const keys = complete.get(candidate.keys[0]) ?? candidate.keys;
                const isResolved = keys.every((key) => queried.has(key));
                return isResolved ? [{ ...candidate, keys }] : [];
            });
            const dropped = candidates.length - resolved.length;
            if (dropped > 0) {
                logger.warn("Station link budget exhausted", { dropped });
            }
            return resolved;
        },
    };
}
