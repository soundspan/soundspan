import {
    normalizeAlbumTitle,
    normalizeArtistName,
} from "../../utils/artistNormalization";
import type { CopyPlays, RecordingCopy } from "./recordingCopy";

/** Play count of anything that can be ranked. */
interface Ranked {
    /** Stable tie-breaker and identity. */
    key: string;
    plays: number;
    lastPlayedAt: Date;
}

/** One recording, with the plays of all its copies in the period. */
export interface RankedRecording extends Ranked {
    /** The copy that names the recording and plays it. */
    copy: RecordingCopy;
}

/** One artist, with the plays of their recordings. */
export interface RankedArtist extends Ranked {
    name: string;
    artistId: string | null;
}

/** One album, with the plays of its recordings. */
export interface RankedAlbum extends Ranked {
    title: string;
    artistName: string;
    albumId: string | null;
    coverArt: string | null;
}

function compareKeys(left: string, right: string): number {
    if (left === right) return 0;
    return left < right ? -1 : 1;
}

function compareRanked(left: Ranked, right: Ranked): number {
    return (
        right.plays - left.plays ||
        right.lastPlayedAt.getTime() - left.lastPlayedAt.getTime() ||
        compareKeys(left.key, right.key)
    );
}

interface Candidate {
    copy: RecordingCopy;
    plays: number;
    lastPlayedMs: number;
}

/** Orders copies: playable first, then most played, latest and key. */
function compareCandidates(left: Candidate, right: Candidate): number {
    return (
        Number(left.copy.unplayableReason !== null) -
            Number(right.copy.unplayableReason !== null) ||
        right.plays - left.plays ||
        right.lastPlayedMs - left.lastPlayedMs ||
        compareKeys(left.copy.key, right.copy.key)
    );
}

/**
 * Lists the copies that can represent each group. A copy without plays in the
 * period may: it is a verified copy from the library, a connected service or
 * the listener's own history.
 */
function collectCandidates(
    copies: ReadonlyMap<string, RecordingCopy>,
    playsByKey: ReadonlyMap<string, CopyPlays>,
    groupOf: (key: string) => string,
): Map<string, Candidate[]> {
    const groups = new Map<string, Candidate[]>();
    for (const copy of copies.values()) {
        const played = playsByKey.get(copy.key);
        const candidate = {
            copy,
            plays: played?.plays ?? 0,
            lastPlayedMs: played?.lastPlayedAt.getTime() ?? 0,
        };
        const group = groupOf(copy.key);
        const candidates = groups.get(group);
        if (candidates) candidates.push(candidate);
        else groups.set(group, [candidate]);
    }
    return groups;
}

function toRankedRecording(
    candidates: readonly Candidate[],
): RankedRecording | null {
    const played = candidates.filter(({ plays }) => plays > 0);
    if (played.length === 0) return null;
    const [representative] = [...candidates].sort(compareCandidates);
    const [key] = played.map(({ copy }) => copy.key).sort(compareKeys);
    return {
        key,
        copy: representative.copy,
        plays: played.reduce((total, { plays }) => total + plays, 0),
        lastPlayedAt: new Date(
            played.reduce(
                (latest, { lastPlayedMs }) => Math.max(latest, lastPlayedMs),
                Number.NEGATIVE_INFINITY,
            ),
        ),
    };
}

/** Ranks the recordings played in a period, after grouping their copies. */
export function rankRecordings(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
    groupOf: (key: string) => string,
): RankedRecording[] {
    const playsByKey = new Map(periodPlays.map((plays) => [plays.key, plays]));
    return [...collectCandidates(copies, playsByKey, groupOf).values()]
        .map(toRankedRecording)
        .filter((recording) => recording !== null)
        .sort(compareRanked);
}

/** Adds up items that share a key, then ranks the sums. */
function rankTotals<T extends Ranked>(
    items: ReadonlyArray<T | null>,
    merge: (kept: T, added: T) => T,
): T[] {
    const totals = new Map<string, T>();
    for (const item of items) {
        if (!item) continue;
        const kept = totals.get(item.key);
        if (!kept) {
            totals.set(item.key, item);
            continue;
        }
        const lastPlayedAt =
            kept.lastPlayedAt > item.lastPlayedAt
                ? kept.lastPlayedAt
                : item.lastPlayedAt;
        const plays = kept.plays + item.plays;
        totals.set(item.key, { ...merge(kept, item), plays, lastPlayedAt });
    }
    return [...totals.values()].sort(compareRanked);
}

/** Describes each played copy, most played first, so its names win a merge. */
function describeCopies<T>(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
    describe: (copy: RecordingCopy, plays: CopyPlays) => T | null,
): Array<T | null> {
    return [...periodPlays].sort(compareRanked).map((plays) => {
        const copy = copies.get(plays.key);
        return copy ? describe(copy, plays) : null;
    });
}

function toRankedArtist(
    copy: RecordingCopy,
    { plays, lastPlayedAt }: CopyPlays,
): RankedArtist | null {
    if (!copy.artist?.name) return null;
    const { id: artistId, name } = copy.artist;
    const key = normalizeArtistName(name);
    return { key, name, artistId, plays, lastPlayedAt };
}

/**
 * Ranks artists by name, so copies from different sources count together.
 * Every play counts for the artist of the copy that was played.
 */
export function rankArtists(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
): RankedArtist[] {
    const items = describeCopies(copies, periodPlays, toRankedArtist);
    return rankTotals(items, (kept, added) => ({
        ...kept,
        artistId: kept.artistId ?? added.artistId,
    }));
}

function toRankedAlbum(
    copy: RecordingCopy,
    { plays, lastPlayedAt }: CopyPlays,
): RankedAlbum | null {
    if (!copy.album?.title || !copy.artist?.name) return null;
    const { id: albumId, title, coverArt } = copy.album;
    const artistName = copy.artist.name;
    const key = JSON.stringify([
        normalizeArtistName(artistName),
        normalizeAlbumTitle(title),
    ]);
    const names = { key, title, artistName };
    return { ...names, albumId, coverArt, plays, lastPlayedAt };
}

/**
 * Ranks albums by artist and title. Every play counts for the album of the
 * copy that was played, so a song on an original and on a compilation counts
 * for each by its own plays.
 */
export function rankAlbums(
    copies: ReadonlyMap<string, RecordingCopy>,
    periodPlays: readonly CopyPlays[],
): RankedAlbum[] {
    const items = describeCopies(copies, periodPlays, toRankedAlbum);
    return rankTotals(items, (kept, added) => ({
        ...kept,
        albumId: kept.albumId ?? added.albumId,
        coverArt: kept.coverArt ?? added.coverArt,
    }));
}
