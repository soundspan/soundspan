/**
 * Pure rules that turn plays, likes, dislikes and saved picks into the artists
 * that steer a listener's suggestions. No database access.
 */
import {
    canonicalizeVariousArtists,
    normalizeArtistName,
    VARIOUS_ARTISTS_CANONICAL,
} from "../../utils/artistNormalization";
import { decodeFederationIdentity } from "../../utils/federationDedup";
import { isRealArtistMbid } from "../../utils/musicIds";

/** Why an artist steers suggestions, strongest evidence first. */
export const SEED_ORIGINS = ["played", "liked", "picked", "library"] as const;
/** One value of {@link SEED_ORIGINS}. */
export type SeedOrigin = (typeof SEED_ORIGINS)[number];

/** Weight of one play. */
export const PLAY_WEIGHT = 1;
/** Weight of one liked song, on any source. */
export const LIKE_WEIGHT = 3;
/** Weight of one disliked song. */
export const DISLIKE_WEIGHT = -3;
/** Weight of one saved artist while the listener has no history. */
export const PICK_WEIGHT = 5;

/** One piece of evidence about an artist. */
export interface TasteSignal {
    name: string;
    artistId?: string | null;
    mbid?: string | null;
    weight: number;
    /** Omitted for dislikes. */
    origin?: SeedOrigin;
}

/** One artist that steers suggestions. */
export interface TasteSeed {
    key: string;
    name: string;
    artistId: string | null;
    weight: number;
    origin: SeedOrigin;
}

/** What the listener's activity says about artists. */
export interface TasteProfile {
    /** Artists that steer suggestions, strongest first. */
    seeds: TasteSeed[];
    /** Every artist with any evidence, disliked ones included. */
    knownKeys: Set<string>;
    /** Their MusicBrainz ids, because providers can spell a name differently. */
    knownMbids: Set<string>;
    /** Artists whose dislikes reach or outweigh everything else. */
    avoidedKeys: Set<string>;
    /** Their MusicBrainz ids. */
    avoidedMbids: Set<string>;
}

type Tally = Omit<TasteSeed, "origin"> & { origin: SeedOrigin | null };

/** Identity of an artist across sources, or null for a placeholder name. */
export function artistKey(name: string): string | null {
    if (canonicalizeVariousArtists(name) === VARIOUS_ARTISTS_CANONICAL) {
        return null;
    }
    const key = normalizeArtistName(name);
    return key && key !== "unknown artist" && key !== "unknown" ? key : null;
}

function strongerOrigin(
    current: SeedOrigin | null,
    next: SeedOrigin | undefined,
): SeedOrigin | null {
    if (!next || !current) return next ?? current;
    return SEED_ORIGINS.indexOf(next) < SEED_ORIGINS.indexOf(current)
        ? next
        : current;
}

function addSignal(tallies: Map<string, Tally>, signal: TasteSignal): void {
    const key = artistKey(signal.name);
    if (!key) return;
    const tally = tallies.get(key);
    if (!tally) {
        tallies.set(key, {
            key,
            name: signal.name.trim(),
            artistId: signal.artistId ?? null,
            weight: signal.weight,
            origin: signal.origin ?? null,
        });
        return;
    }
    tally.weight += signal.weight;
    tally.artistId ??= signal.artistId ?? null;
    tally.origin = strongerOrigin(tally.origin, signal.origin);
}

/** Real MusicBrainz ids of the artists that pass `isWanted`, in lower case. */
function collectMbids(
    signals: readonly TasteSignal[],
    isWanted: (key: string) => boolean,
): Set<string> {
    return new Set(
        signals.flatMap(({ name, mbid }) => {
            const key = artistKey(name);
            // An artist of a peer can carry the real id in an encoded form.
            const id = decodeFederationIdentity(mbid ?? "");
            if (!key || !isRealArtistMbid(id)) return [];
            return isWanted(key) ? [id.toLowerCase()] : [];
        }),
    );
}

/**
 * Combine evidence per artist. An artist whose dislikes reach or outweigh the
 * plays, likes and picks steers nothing, but stays known.
 */
export function buildTasteProfile(
    signals: readonly TasteSignal[],
): TasteProfile {
    const tallies = new Map<string, Tally>();
    for (const signal of signals) addSignal(tallies, signal);
    const seeds = [...tallies.values()]
        .flatMap(({ origin, ...tally }) =>
            origin && tally.weight > 0 ? [{ ...tally, origin }] : [],
        )
        .sort(
            (left, right) =>
                right.weight - left.weight || left.key.localeCompare(right.key),
        );
    const seedKeys = new Set(seeds.map(({ key }) => key));
    const avoidedKeys = new Set(
        signals
            .filter(({ weight }) => weight < 0)
            .flatMap(({ name }) => artistKey(name) ?? [])
            .filter((key) => !seedKeys.has(key)),
    );
    return {
        seeds,
        knownKeys: new Set(tallies.keys()),
        knownMbids: collectMbids(signals, () => true),
        avoidedKeys,
        avoidedMbids: collectMbids(signals, (key) => avoidedKeys.has(key)),
    };
}
