/**
 * Pure rules for listener taste: limits, normalization, the hint weight and
 * how a saved artist maps onto the current library. No database access.
 */
import { normalizeArtistName } from "../../utils/artistNormalization";

/** Most artists one listener can save. */
export const MAX_PREFERRED_ARTISTS = 20;
/** Most genres one listener can save. */
export const MAX_PREFERRED_GENRES = 20;
/** Longest genre value accepted from tags and from requests. */
export const MAX_GENRE_LENGTH = 100;
/** Distinct played tracks after which saved choices stop steering selection. */
export const TASTE_HISTORY_LIMIT = 50;

/**
 * Nested create for every account-creation path. Prisma writes it in the same
 * transaction as the user, so a listener never exists without a prompt state.
 */
export const NEW_LISTENER_TASTE_PROFILE = {
    create: { status: "PENDING" },
} as const;

/** Case-fold a genre the way the genre station predicates compare it. */
export function normalizeGenre(value: string): string {
    return value.trim().toLowerCase();
}

/** Weight of saved choices: 1 with no history, 0 from the history limit on. */
export function tasteHintWeight(distinctPlayedTracks: number): number {
    const remaining = 1 - distinctPlayedTracks / TASTE_HISTORY_LIMIT;
    return Math.min(1, Math.max(0, remaining));
}

/** Open recommendation seeds that saved artists may fill at this weight. */
export function tasteSeedSlots(openSlots: number, weight: number): number {
    return Math.round(openSlots * weight);
}

/** A saved artist row with the snapshot taken when the listener chose it. */
export interface SavedArtistRow {
    id: string;
    artistId: string | null;
    artistMbid: string | null;
    artistName: string;
}

/** An artist with at least one track in the visible library. */
export interface PlayableArtist {
    id: string;
    mbid: string;
    name: string;
    displayName: string | null;
    normalizedName: string;
}

/** A saved artist and its playable match, or null while it is unavailable. */
export interface ResolvedSavedArtist {
    row: SavedArtistRow;
    artist: PlayableArtist | null;
}

function findRemovedArtist(
    row: SavedArtistRow,
    playable: readonly PlayableArtist[],
): PlayableArtist | null {
    const byMbid = playable.find((artist) => artist.mbid === row.artistMbid);
    if (byMbid) return byMbid;
    const name = normalizeArtistName(row.artistName);
    if (!name) return null;
    const byName = playable.filter((artist) => artist.normalizedName === name);
    return byName.length === 1 ? byName[0] : null;
}

/**
 * Match saved artists to the library. A row whose artist was deleted resolves
 * by MBID, then by an unambiguous normalized name. A deleted row that resolves
 * to an artist the listener also saved directly is a duplicate and is dropped.
 */
export function resolveSavedArtists(
    rows: readonly SavedArtistRow[],
    playable: readonly PlayableArtist[],
): ResolvedSavedArtist[] {
    const byId = new Map(playable.map((artist) => [artist.id, artist]));
    const taken = new Set(rows.flatMap((row) => row.artistId ?? []));
    const resolved: ResolvedSavedArtist[] = [];
    for (const row of rows) {
        if (row.artistId !== null) {
            resolved.push({ row, artist: byId.get(row.artistId) ?? null });
            continue;
        }
        const artist = findRemovedArtist(row, [...byId.values()]);
        if (artist && taken.has(artist.id)) continue;
        if (artist) taken.add(artist.id);
        resolved.push({ row, artist });
    }
    return resolved;
}
