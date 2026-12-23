import type { CopyPlays, PlaySource, RecordingCopy } from "./recordingCopy";
import type { RankedRecording } from "./recordingRanking";
import type { StatisticsPeriod } from "./statisticsPeriod";

/** Plays that carry neither a stored track nor a track key. */
export interface UnidentifiedPlays {
    source: PlaySource;
    plays: number;
}

/** Counts plays by source. Every play of the period lands in one source. */
export function countSources(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
    unidentified: readonly UnidentifiedPlays[],
): Record<PlaySource, number> {
    const counts = { local: 0, peer: 0, tidal: 0, youtube: 0, unknown: 0 };
    for (const { key, plays } of periodPlays) {
        counts[copies.get(key)?.source ?? "unknown"] += plays;
    }
    for (const { source, plays } of unidentified) counts[source] += plays;
    return counts;
}

/** How many plays lost their stored track, and how many a snapshot still names. */
export interface PlayDataQuality {
    playsWithoutRecording: number;
    playsNamedBySnapshot: number;
}

/** Counts plays whose recording has no stored track left. */
export function assessDataQuality(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
    unidentified: readonly UnidentifiedPlays[],
): PlayDataQuality {
    let playsNamedBySnapshot = 0;
    let playsWithoutRecording = 0;
    for (const { key, plays } of periodPlays) {
        const copy = copies.get(key);
        if (copy?.isStored) continue;
        playsWithoutRecording += plays;
        if (copy?.title) playsNamedBySnapshot += plays;
    }
    for (const { plays } of unidentified) playsWithoutRecording += plays;
    return { playsWithoutRecording, playsNamedBySnapshot };
}

/**
 * Keeps the recordings whose first play falls inside the period. The first
 * play is the earliest play of any copy in the history that is left.
 */
export function selectDiscoveries(
    recordings: readonly RankedRecording[],
    allPlays: readonly CopyPlays[],
    groupOf: (key: string) => string,
    { start, end }: Pick<StatisticsPeriod, "start" | "end">,
): RankedRecording[] {
    const firstPlays = new Map<string, Date>();
    for (const { key, firstPlayedAt } of allPlays) {
        const group = groupOf(key);
        const known = firstPlays.get(group);
        if (!known || firstPlayedAt < known) {
            firstPlays.set(group, firstPlayedAt);
        }
    }
    return recordings.filter(({ key }) => {
        const first = firstPlays.get(groupOf(key));
        return (
            first !== undefined &&
            (!start || first >= start) &&
            (!end || first < end)
        );
    });
}

/**
 * Counts the visible library recordings that the listener has played. A peer
 * copy hidden behind another copy counts as that copy, as in the library.
 */
export function countPlayedLibraryRecordings(
    copies: ReadonlyMap<string, RecordingCopy>,
    allPlays: readonly CopyPlays[],
): number {
    const played = new Set<string>();
    for (const { key } of allPlays) {
        const copy = copies.get(key);
        const shownKey = copy?.library?.isDeduplicated ? copy.dedupOfKey : key;
        if (shownKey && copies.get(shownKey)?.library?.isVisible) {
            played.add(shownKey);
        }
    }
    return played.size;
}
