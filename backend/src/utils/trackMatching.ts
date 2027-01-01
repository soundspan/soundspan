/**
 * Shared track matching utilities.
 *
 * Extracted from spotifyImport.ts for reuse across import flows
 * (Spotify, Deezer, YT Music, Tidal).
 */

import {
    hasLettersOrNumbers,
    normalizeNameText,
    toComparableText,
} from "./nameText";
import { canBeSameArtist } from "./artistCredit";
import { normalizeQuotes, normalizeFullwidth } from "./stringNormalization";
import type { M3UEntry } from "../services/m3uParser";

// ── String normalization helpers ──────────────────────────────────

/**
 * Normalizes quote and apostrophe variants to improve cross-source matching.
 */
export function normalizeApostrophes(str: string): string {
    return normalizeQuotes(normalizeFullwidth(str));
}

/**
 * Produces a lowercase, accent-free, punctuation-stripped string in any script.
 * Use it to look up `Artist.normalizedName`, which has the same Unicode form.
 */
export function normalizeString(str: string): string {
    return normalizeNameText(str);
}

/** Produces the text of a name that the exact and fuzzy tiers compare. */
function comparableName(str: string): string {
    return toComparableText(normalizeNameText(str));
}

/**
 * Removes common release suffixes (remaster/live/version/etc.) from titles.
 */
export function stripTrackSuffix(str: string): string {
    return normalizeApostrophes(str)
        .replace(
            /\s*-\s*(\d{4}\s+)?(remaster(ed)?|deluxe|bonus|single|radio edit|remix|acoustic|live|mono|stereo|version|edition|mix)(\s+\d{4})?(\s+(version|edition|mix))?.*$/i,
            "",
        )
        .replace(/\s*-\s*\d{4}\s*$/, "")
        .replace(
            /\s*\([^)]*(?:live at|live from|recorded at|performed at)[^)]*\)\s*/gi,
            " ",
        )
        .replace(/\s*\([^)]*remaster[^)]*\)\s*/gi, " ")
        .replace(/\s*\([^)]*version[^)]*\)\s*/gi, " ")
        .replace(/\s*\([^)]*edition[^)]*\)\s*/gi, " ")
        .replace(/\s*\(\s*live\s*(\d{4})?\s*\)\s*/gi, " ")
        .replace(/\s*\[[^\]]*\]\s*/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Canonicalizes a track title for deterministic matching. A title that is only
 * a suffix, such as "[Untitled]", stays as it is.
 */
export function normalizeTrackTitle(str: string): string {
    return comparableName(stripTrackSuffix(str) || str);
}

/**
 * Text of a title for the fuzzy tiers, which compare it with its suffix. The
 * suffix of a symbol-only title does not count: "★ (Live)" is not "☆ (Live)".
 */
function fuzzyTitle(title: string): string {
    const withoutSuffix = normalizeTrackTitle(title);
    return hasLettersOrNumbers(withoutSuffix)
        ? comparableName(title)
        : withoutSuffix;
}

/** Part of a symbol-only name says nothing: "!!!" is not "!!!!". */
function canOverlap(first: string, second: string): boolean {
    return hasLettersOrNumbers(first) && hasLettersOrNumbers(second);
}

/**
 * Normalizes album titles using the same suffix-stripping strategy as tracks.
 */
export function normalizeAlbumForMatching(str: string): string {
    return stripTrackSuffix(str).trim();
}

// ── Similarity scoring ────────────────────────────────────────────

/**
 * Computes a 0-100 similarity score between two strings.
 */
export function stringSimilarity(a: string, b: string): number {
    return normalizedStringSimilarity(comparableName(a), comparableName(b));
}

function normalizedStringSimilarity(s1: string, s2: string): number {
    // A blank name is unknown, so it is not the same as another blank name.
    if (!s1 || !s2) return 0;
    if (s1 === s2) return 100;

    const score = partialSimilarity(s1, s2);
    return score > 0 && canOverlap(s1, s2) ? score : 0;
}

function partialSimilarity(s1: string, s2: string): number {
    if (s1.includes(s2) || s2.includes(s1)) {
        const longer = Math.max(s1.length, s2.length);
        const shorter = Math.min(s1.length, s2.length);
        return Math.round((shorter / longer) * 100);
    }

    const words1 = new Set(s1.split(" "));
    const words2 = new Set(s2.split(" "));
    const intersection = [...words1].filter((w) => words2.has(w)).length;
    const union = new Set([...words1, ...words2]).size;

    return Math.round((intersection / union) * 100);
}

// ── Local library matching ────────────────────────────────────────

export interface TrackMatchInput {
    artist: string;
    title: string;
    album?: string;
    duration?: number;
    isrc?: string;
}

export interface LocalTrackCandidate {
    id: string;
    title: string;
    duration: number;
    albumTitle: string;
    artistName: string;
    filePath?: string;
    isrc?: string | null;
}

export interface TrackMatchResult {
    trackId: string;
    matchType: "path" | "filename" | "exact" | "fuzzy";
    matchConfidence: number;
}

interface IndexedTrackCandidate {
    readonly candidate: LocalTrackCandidate;
    readonly normalizedArtist: string;
    readonly normalizedExactTitle: string;
    readonly normalizedFuzzyTitle: string;
    readonly normalizedAlbum: string;
}

/**
 * Immutable lookup view for matching multiple remote tracks against one local
 * library snapshot.
 */
export interface TrackMatchIndex {
    readonly candidates: ReadonlyArray<IndexedTrackCandidate>;
    readonly byArtistTitle: ReadonlyMap<
        string,
        ReadonlyArray<IndexedTrackCandidate>
    >;
}

function normalizePathForMatching(filePath: string): string {
    return filePath
        .replace(/\\/g, "/")
        .replace(/\/+/g, "/")
        .trim()
        .toLowerCase();
}

function getFilenameStem(filePath: string): string {
    const normalizedPath = filePath.replace(/\\/g, "/");
    const segments = normalizedPath.split("/");
    const filename = segments[segments.length - 1] || "";
    return filename.replace(/\.[^.]+$/, "");
}

/** Title that a filename gives, or an empty text when it has no words. */
function filenameTitle(filePath: string): string {
    const title = comparableName(stripTrackSuffix(getFilenameStem(filePath)));
    return hasLettersOrNumbers(title) ? title : "";
}

/**
 * Precomputes candidate normalization once for repeated metadata matching.
 *
 * @param candidates Local library snapshot; the array is not mutated.
 */
export function buildTrackMatchIndex(
    candidates: ReadonlyArray<LocalTrackCandidate>,
): TrackMatchIndex {
    const indexedCandidates = candidates.map((candidate) => ({
        candidate,
        normalizedArtist: comparableName(candidate.artistName),
        normalizedExactTitle: normalizeTrackTitle(candidate.title),
        normalizedFuzzyTitle: fuzzyTitle(candidate.title),
        normalizedAlbum: comparableName(
            normalizeAlbumForMatching(candidate.albumTitle),
        ),
    }));
    const byArtistTitle = new Map<string, IndexedTrackCandidate[]>();

    for (const indexed of indexedCandidates) {
        const key = artistTitleKey(
            indexed.normalizedArtist,
            indexed.normalizedExactTitle,
        );
        const matches = byArtistTitle.get(key);
        if (matches) matches.push(indexed);
        else byArtistTitle.set(key, [indexed]);
    }

    return { candidates: indexedCandidates, byArtistTitle };
}

function matchTrackExact(
    normalizedArtist: string,
    normalizedTitle: string,
    normalizedAlbum: string | undefined,
    index: TrackMatchIndex,
): TrackMatchResult | null {
    if (!normalizedArtist || !normalizedTitle) return null;

    const candidates = index.byArtistTitle.get(
        artistTitleKey(normalizedArtist, normalizedTitle),
    );
    if (!candidates?.length) return null;

    if (normalizedAlbum) {
        const exact = candidates.find(
            (entry) => entry.normalizedAlbum === normalizedAlbum,
        );
        if (exact) return exactTrackMatch(exact.candidate.id, 100);

        const variant = candidates.find(
            (entry) =>
                canOverlap(entry.normalizedAlbum, normalizedAlbum) &&
                (entry.normalizedAlbum.includes(normalizedAlbum) ||
                    normalizedAlbum.includes(entry.normalizedAlbum)),
        );
        if (variant) return exactTrackMatch(variant.candidate.id, 95);
    }

    return exactTrackMatch(candidates[0].candidate.id, 85);
}

function exactTrackMatch(
    trackId: string,
    matchConfidence: number,
): TrackMatchResult {
    return { trackId, matchType: "exact", matchConfidence };
}

/** A close title never makes up for a different artist. */
function isPossibleArtist(
    wanted: TrackMatchInput,
    candidate: LocalTrackCandidate,
): boolean {
    return canBeSameArtist(
        { ...wanted, titles: [wanted.title] },
        {
            artist: candidate.artistName,
            titles: [candidate.title],
            duration: candidate.duration,
            isrc: candidate.isrc,
        },
    );
}

function matchTrackFuzzy(
    input: TrackMatchInput,
    normalizedArtist: string,
    normalizedTitle: string,
    index: TrackMatchIndex,
): TrackMatchResult | null {
    let bestScore = 0;
    let bestMatch: LocalTrackCandidate | null = null;
    const artistScoreCache = new Map<string, number>();

    for (const indexed of index.candidates) {
        let artistScore = artistScoreCache.get(indexed.normalizedArtist);
        if (artistScore === undefined) {
            artistScore = normalizedStringSimilarity(
                normalizedArtist,
                indexed.normalizedArtist,
            );
            artistScoreCache.set(indexed.normalizedArtist, artistScore);
        }
        const titleScore = normalizedStringSimilarity(
            normalizedTitle,
            indexed.normalizedFuzzyTitle,
        );
        const score = titleScore * 0.6 + artistScore * 0.4;

        if (
            score > bestScore &&
            score >= 70 &&
            isPossibleArtist(input, indexed.candidate)
        ) {
            bestScore = score;
            bestMatch = indexed.candidate;
        }
    }

    if (!bestMatch) return null;
    return {
        trackId: bestMatch.id,
        matchType: "fuzzy",
        matchConfidence: Math.round(bestScore),
    };
}

/**
 * Matches metadata against a reusable normalized candidate index.
 * Uses exact artist/album/title, album-variant, artist/title, then fuzzy tiers.
 *
 * @param input Remote metadata to match.
 * @param index Precomputed local library snapshot.
 */
export function matchTrackAgainstIndex(
    input: TrackMatchInput,
    index: TrackMatchIndex,
): TrackMatchResult | null {
    if (!index.candidates.length) return null;

    const normalizedArtist = comparableName(input.artist);
    const normalizedExactTitle = normalizeTrackTitle(input.title);
    const normalizedAlbum = input.album
        ? comparableName(normalizeAlbumForMatching(input.album))
        : undefined;
    const exact = matchTrackExact(
        normalizedArtist,
        normalizedExactTitle,
        normalizedAlbum,
        index,
    );
    if (exact) return exact;

    return matchTrackFuzzy(
        input,
        normalizedArtist,
        fuzzyTitle(input.title),
        index,
    );
}

/**
 * Matches one remote track against a local candidate list.
 *
 * Prefer `buildTrackMatchIndex` and `matchTrackAgainstIndex` when matching
 * multiple inputs against the same candidates.
 */
export function matchTrackAgainstLibrary(
    input: TrackMatchInput,
    candidates: ReadonlyArray<LocalTrackCandidate>,
): TrackMatchResult | null {
    return matchTrackAgainstIndex(input, buildTrackMatchIndex(candidates));
}

// ── M3U match index ───────────────────────────────────────────────

/**
 * A library candidate with its match-tier normalizations precomputed.
 */
export interface IndexedM3UCandidate {
    candidate: LocalTrackCandidate;
    /** Normalized file path; empty string when the candidate has no path. */
    normalizedPath: string;
    /** Comparable text of the artist name (exact and fuzzy tiers). */
    normalizedArtist: string;
    /** `normalizeTrackTitle` of the track title (exact tier). */
    normalizedExactTitle: string;
    /** `fuzzyTitle` of the track title (fuzzy tier). */
    normalizedFuzzyTitle: string;
}

/**
 * Precomputed lookup structures for matching many M3U entries against the
 * same library snapshot. Build once per playlist with `buildM3UMatchIndex`.
 */
export interface M3UMatchIndex {
    /** All candidates in deterministic (filePath, id) order. */
    sorted: IndexedM3UCandidate[];
    /**
     * Path-tier buckets keyed by the final normalized path segment. Every
     * path-tier condition (equality or `/`-boundary suffix in either
     * direction) requires the entry and candidate to share their final path
     * segment, so a match can only live in the entry's own bucket.
     */
    pathBuckets: Map<string, IndexedM3UCandidate[]>;
    /** First sorted candidate per normalized filename stem. */
    byFilenameStem: Map<string, LocalTrackCandidate>;
    /** First sorted candidate per normalized `artist\u0000title` pair. */
    byArtistTitle: Map<string, LocalTrackCandidate>;
}

function lastPathSegment(normalizedPath: string): string {
    const separatorIndex = normalizedPath.lastIndexOf("/");
    if (separatorIndex === -1) return normalizedPath;
    return normalizedPath.slice(separatorIndex + 1);
}

function artistTitleKey(normalizedArtist: string, normalizedTitle: string) {
    return `${normalizedArtist}\u0000${normalizedTitle}`;
}

/**
 * Builds the reusable match index for `matchM3UEntryAgainstLibrary`.
 * Sorting and normalization happen once here instead of once per entry.
 */
export function buildM3UMatchIndex(
    candidates: LocalTrackCandidate[],
): M3UMatchIndex {
    const sorted = [...candidates]
        .sort((a, b) => {
            const pathCompare = (a.filePath || "").localeCompare(
                b.filePath || "",
            );
            if (pathCompare !== 0) return pathCompare;
            return a.id.localeCompare(b.id);
        })
        .map((candidate) => ({
            candidate,
            normalizedPath: candidate.filePath
                ? normalizePathForMatching(candidate.filePath)
                : "",
            normalizedArtist: comparableName(candidate.artistName),
            normalizedExactTitle: normalizeTrackTitle(candidate.title),
            normalizedFuzzyTitle: fuzzyTitle(candidate.title),
        }));

    const pathBuckets = new Map<string, IndexedM3UCandidate[]>();
    const byFilenameStem = new Map<string, LocalTrackCandidate>();
    const byArtistTitle = new Map<string, LocalTrackCandidate>();

    for (const indexed of sorted) {
        const { candidate } = indexed;
        if (candidate.filePath) {
            const segment = lastPathSegment(indexed.normalizedPath);
            const bucket = pathBuckets.get(segment);
            if (bucket) {
                bucket.push(indexed);
            } else {
                pathBuckets.set(segment, [indexed]);
            }

            const stem = filenameTitle(candidate.filePath);
            if (stem.length > 0 && !byFilenameStem.has(stem)) {
                byFilenameStem.set(stem, candidate);
            }
        }

        const key = artistTitleKey(
            indexed.normalizedArtist,
            indexed.normalizedExactTitle,
        );
        if (!byArtistTitle.has(key)) {
            byArtistTitle.set(key, candidate);
        }
    }

    return { sorted, pathBuckets, byFilenameStem, byArtistTitle };
}

function matchM3UEntryFuzzy(
    input: TrackMatchInput,
    normalizedArtist: string,
    normalizedFuzzyTitle: string,
    index: M3UMatchIndex,
): TrackMatchResult | null {
    let bestScore = 0;
    let bestMatch: LocalTrackCandidate | null = null;

    // Artist names repeat across a library, so score each distinct one once.
    const artistScoreCache = new Map<string, number>();

    for (const indexed of index.sorted) {
        let artistScore = artistScoreCache.get(indexed.normalizedArtist);
        if (artistScore === undefined) {
            artistScore = normalizedStringSimilarity(
                normalizedArtist,
                indexed.normalizedArtist,
            );
            artistScoreCache.set(indexed.normalizedArtist, artistScore);
        }

        // A title score is at most 100, so this bound is exact: candidates
        // that cannot reach the 70 threshold or beat the current best can
        // skip the title comparison without changing the outcome.
        const maxPossibleScore = 100 * 0.6 + artistScore * 0.4;
        if (maxPossibleScore < 70 || maxPossibleScore <= bestScore) {
            continue;
        }

        const titleScore = normalizedStringSimilarity(
            normalizedFuzzyTitle,
            indexed.normalizedFuzzyTitle,
        );
        // Title weighted 60%, artist 40%
        const score = titleScore * 0.6 + artistScore * 0.4;

        if (
            score > bestScore &&
            score >= 70 &&
            isPossibleArtist(input, indexed.candidate)
        ) {
            bestScore = score;
            bestMatch = indexed.candidate;
        }
    }

    if (!bestMatch) return null;
    return {
        trackId: bestMatch.id,
        matchType: "fuzzy",
        matchConfidence: Math.round(bestScore),
    };
}

/**
 * Match an M3U entry against the local library using the agreed tier order:
 * 1. Normalized file path suffix match
 * 2. Filename stem match
 * 3. Exact metadata match
 * 4. Fuzzy metadata match
 *
 * The album-aware strategies of `matchTrackAgainstLibrary` cannot fire on
 * this path — M3U entries carry no album, and the exact artist+title tier
 * has already missed by the time the fuzzy tier runs — so the fuzzy tier
 * replicates only the fuzzy strategy over the precomputed index.
 */
export function matchM3UEntryAgainstLibrary(
    entry: M3UEntry,
    index: M3UMatchIndex,
): TrackMatchResult | null {
    if (!index.sorted.length) return null;

    const entryPath = normalizePathForMatching(entry.filePath);
    const bucket = index.pathBuckets.get(lastPathSegment(entryPath));
    if (bucket) {
        for (const { candidate, normalizedPath } of bucket) {
            if (
                normalizedPath === entryPath ||
                entryPath.endsWith(`/${normalizedPath}`) ||
                normalizedPath.endsWith(`/${entryPath}`)
            ) {
                return {
                    trackId: candidate.id,
                    matchType: "path",
                    matchConfidence: 100,
                };
            }
        }
    }

    const entryFilename = filenameTitle(entry.filePath);
    if (entryFilename.length > 0) {
        const filenameHit = index.byFilenameStem.get(entryFilename);
        if (filenameHit) {
            return {
                trackId: filenameHit.id,
                matchType: "filename",
                matchConfidence: 98,
            };
        }
    }

    if (entry.artist && entry.title) {
        const normalizedArtist = comparableName(entry.artist);
        const normalizedTitle = normalizeTrackTitle(entry.title);
        const exactHit =
            normalizedArtist && normalizedTitle
                ? index.byArtistTitle.get(
                      artistTitleKey(normalizedArtist, normalizedTitle),
                  )
                : undefined;
        if (exactHit) {
            return {
                trackId: exactHit.id,
                matchType: "exact",
                matchConfidence: 100,
            };
        }

        return matchM3UEntryFuzzy(
            {
                artist: entry.artist,
                title: entry.title,
                duration: entry.durationSeconds ?? undefined,
            },
            normalizedArtist,
            fuzzyTitle(entry.title),
            index,
        );
    }

    return null;
}
