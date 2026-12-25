/**
 * Pure rules for new releases: which MusicBrainz release groups count, how well
 * a release fits a listener, and which ones one day's shelf shows.
 */
import { isValidMbid } from "../../utils/musicIds";
import { isPlainObject } from "../../utils/plainObject";
import { getSeededRandom } from "../artistSlotAllocation";
import {
    artistKey,
    type TasteProfile,
} from "../listenerTaste/tasteProfilePolicy";
import { filterLibraryArtistReleaseGroups } from "../metadata/discographyFiltering";
import type { MusicBrainzReleaseGroupSearchResult } from "../musicbrainz";
import { REST_DAYS, restShare } from "./suggestionPolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Days for which a release counts as new. */
export const NEW_RELEASE_DAYS = 90;
/** Days that announced releases are listed ahead of their date. */
export const UPCOMING_RELEASE_DAYS = 90;
/** Artist weight is damped, so one favorite cannot fill the shelf. */
const ARTIST_WEIGHT_EXPONENT = 0.5;
/** Share of its score that a release keeps on the last day it counts as new. */
const OLDEST_SHARE = 0.25;
/** Most releases of one artist on one shelf. */
const MAX_PER_ARTIST = 2;
const RELEASE_TYPES = new Set(["Album", "EP", "Single"]);
const FULL_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** First and last release day, both included. */
export interface ReleaseWindow {
    from: Date;
    to: Date;
}

/** One release as it is stored for all listeners. */
export interface ReleaseEntry {
    rgMbid: string;
    title: string;
    /** First credited artist. */
    artistName: string;
    /** All credited artists as printed. */
    artistCredit: string;
    artistMbids: string[];
    primaryType: string;
    releaseDate: Date;
}

/** The part of a taste profile that rules releases out. */
export type AvoidedArtists = Pick<TasteProfile, "avoidedKeys" | "avoidedMbids">;

/** Move a UTC day by a number of days. */
export function addDays(day: Date, days: number): Date {
    return new Date(day.getTime() + days * DAY_MS);
}

/** Every release day that is stored around `day`. */
export function releaseLookupWindow(day: Date): ReleaseWindow {
    return {
        from: addDays(day, -NEW_RELEASE_DAYS),
        to: addDays(day, UPCOMING_RELEASE_DAYS),
    };
}

/** Write a UTC day as `YYYY-MM-DD`. */
export function toDateText(day: Date): string {
    return day.toISOString().slice(0, 10);
}

/** Read a complete date. A year or a month alone names no release day. */
function parseReleaseDay(value: unknown): Date | null {
    if (typeof value !== "string" || !FULL_DATE.test(value)) return null;
    const day = new Date(`${value}T00:00:00Z`);
    const isReal = !Number.isNaN(day.getTime()) && toDateText(day) === value;
    return isReal ? day : null;
}

type Credit = Pick<ReleaseEntry, "artistName" | "artistCredit" | "artistMbids">;

function parseCredit(value: unknown): Credit | null {
    if (!Array.isArray(value) || !value.every(isPlainObject)) return null;
    const credits = value as {
        name?: string;
        joinphrase?: string;
        artist?: { id?: string; name?: string };
    }[];
    const artistName = credits[0]?.artist?.name ?? credits[0]?.name;
    const artistMbids = credits.flatMap(({ artist }) =>
        isValidMbid(artist?.id) ? artist.id.toLowerCase() : [],
    );
    // A credit with a gap could hide an artist that the listener dislikes.
    if (!artistName || artistMbids.length < credits.length) return null;
    const artistCredit = credits
        .map(({ name, artist, joinphrase }) =>
            [name ?? artist?.name ?? "", joinphrase ?? ""].join(""),
        )
        .join("");
    return { artistName, artistCredit: artistCredit.trim(), artistMbids };
}

/** Tell whether an entry names its id, title and artists. */
export function isReadableGroup(
    group: MusicBrainzReleaseGroupSearchResult,
): boolean {
    return (
        isValidMbid(group.id) &&
        group.title.trim() !== "" &&
        parseCredit(group["artist-credit"]) !== null
    );
}

/**
 * Turn a MusicBrainz search result into a release, or null when it is not a
 * studio album, EP or single with a complete date inside the window.
 */
export function toReleaseEntry(
    group: MusicBrainzReleaseGroupSearchResult,
    { from, to }: ReleaseWindow,
): ReleaseEntry | null {
    const primaryType = group["primary-type"] ?? "";
    const releaseDate = parseReleaseDay(group["first-release-date"]);
    const credit = parseCredit(group["artist-credit"]);
    if (!isReadableGroup(group)) return null;
    if (!releaseDate || releaseDate < from || releaseDate > to) return null;
    if (!credit || !RELEASE_TYPES.has(primaryType)) return null;
    if (filterLibraryArtistReleaseGroups([group]).length === 0) return null;
    return {
        rgMbid: group.id.toLowerCase(),
        title: group.title.trim(),
        ...credit,
        primaryType,
        releaseDate,
    };
}

/**
 * Tell whether a release has an artist that the listener dislikes. The first
 * artist is also compared by name, because untagged songs carry no real id.
 */
export function hasAvoidedArtist(
    {
        artistName,
        artistMbids,
    }: Pick<ReleaseEntry, "artistName" | "artistMbids">,
    { avoidedKeys, avoidedMbids }: AvoidedArtists,
): boolean {
    return (
        avoidedKeys.has(artistKey(artistName) ?? "") ||
        artistMbids.some((mbid) => avoidedMbids.has(mbid))
    );
}

/** How strongly the listener follows the credited artists. */
function artistWeight(
    release: ReleaseEntry,
    weights: ReadonlyMap<string, number>,
): number {
    return Math.max(
        0,
        ...release.artistMbids.map((id) => weights.get(id) ?? 0),
    );
}

/** Newer releases count more, down to {@link OLDEST_SHARE}. */
function freshness(releaseDate: Date, day: Date): number {
    const age = Math.max(0, day.getTime() - releaseDate.getTime()) / DAY_MS;
    const aged = Math.min(1, age / NEW_RELEASE_DAYS);
    return 1 - (1 - OLDEST_SHARE) * aged;
}

/**
 * Tell whether a release starts a new run on the shelf today. After its first
 * day a release rests, and it starts again when the rest is over.
 */
export function startsRun(
    shownOn: Date | null | undefined,
    day: Date,
): boolean {
    return !shownOn || shownOn <= addDays(day, -REST_DAYS);
}

/** Inputs of {@link drawReleases}. */
export interface ReleaseDraw {
    releases: readonly ReleaseEntry[];
    /** Weight of each followed artist, by MusicBrainz id. */
    weights: ReadonlyMap<string, number>;
    /** Day on which each release started its current run on the shelf. */
    shownOn: ReadonlyMap<string, Date>;
    userId: string;
    day: Date;
    size: number;
}

/**
 * A stable number above 0 and up to 1 for a seed. The mixing steps (the
 * finalizer of MurmurHash3) spread seeds that differ in the date only.
 */
function seededShare(seed: string): number {
    let bits = getSeededRandom(seed);
    bits = Math.imul(bits ^ (bits >>> 16), 0x85ebca6b);
    bits = Math.imul(bits ^ (bits >>> 13), 0xc2b2ae35);
    bits ^= bits >>> 16;
    return ((bits >>> 0) + 1) / 2 ** 32;
}

/**
 * Weighted sampling without replacement (Efraimidis-Spirakis). Every release
 * has its own seed, so a release found later the same day does not reorder the
 * others.
 */
function drawOrder(draw: ReleaseDraw, release: ReleaseEntry): number {
    const { userId, day, weights } = draw;
    const shownOn = draw.shownOn.get(release.rgMbid);
    const isFirstDay = shownOn?.getTime() === day.getTime();
    const weight =
        Math.pow(artistWeight(release, weights), ARTIST_WEIGHT_EXPONENT) *
        freshness(release.releaseDate, day) *
        (isFirstDay ? 1 : restShare(shownOn, day));
    const seed = `releases-${userId}-${toDateText(day)}-${release.rgMbid}`;
    return Math.log(seededShare(seed)) / weight;
}

/** Limit every credited artist, featured ones included. */
function capPerArtist(releases: readonly ReleaseEntry[]): ReleaseEntry[] {
    const counts = new Map<string, number>();
    const countOf = (mbid: string) => counts.get(mbid) ?? 0;
    return releases.filter(({ artistMbids }) => {
        const artists = [...new Set(artistMbids)];
        if (artists.some((mbid) => countOf(mbid) >= MAX_PER_ARTIST)) {
            return false;
        }
        for (const mbid of artists) counts.set(mbid, countOf(mbid) + 1);
        return true;
    });
}

/**
 * Draw one day's shelf, newest release first. Releases of favorite artists and
 * newer releases are drawn more often. The same inputs give the same shelf.
 */
export function drawReleases(draw: ReleaseDraw): ReleaseEntry[] {
    const drawn = draw.releases
        .map((release) => ({ release, order: drawOrder(draw, release) }))
        .sort((left, right) => right.order - left.order)
        .map(({ release }) => release);
    return capPerArtist(drawn)
        .slice(0, draw.size)
        .sort(
            (left, right) =>
                right.releaseDate.getTime() - left.releaseDate.getTime() ||
                left.rgMbid.localeCompare(right.rgMbid),
        );
}
