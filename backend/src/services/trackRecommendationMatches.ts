import type { Prisma } from "@prisma/client";
import * as fuzz from "fuzzball";
import { z } from "zod";
import {
    extractPrimaryArtist,
    normalizeArtistName,
} from "../utils/artistNormalization";
import { normalizeForMatching, calculateSimilarity } from "../utils/fuzzyMatch";
import { hasLettersOrNumbers } from "../utils/nameText";
import { withNumericFileSize } from "../utils/recordingBytes";

/** The maximum number of provider suggestions for one recommendation request. */
export const TRACK_RECOMMENDATION_LIMIT = 20;

const suggestionSchema = z.object({
    name: z.string().trim().min(1),
    artist: z
        .union([z.string(), z.object({ name: z.string() })])
        .optional()
        .catch(undefined),
    match: z.union([z.string(), z.number()]).optional().catch(undefined),
    url: z.string().nullable().catch(null),
});

type Recording = Prisma.TrackGetPayload<{
    include: { album: { include: { artist: true } } };
}>;
type MatchKeys = { normalizedTitle: string; normalizedArtist: string };
type PreparedCandidate = MatchKeys & { track: Recording };

function stripTrackVersionSuffix(input: string): string {
    return input
        .replace(/['`′ʼ]/g, "'")
        .replace(
            /\s*-\s*(\d{4}\s+)?(remaster(ed)?|deluxe|bonus|single|radio edit|remix|acoustic|live|mono|stereo|version|edition|mix)(\s+\d{4})?.*$/i,
            "",
        )
        .replace(
            /\s*\([^)]*(remaster|version|edition|mix|live)[^)]*\)\s*/gi,
            " ",
        )
        .replace(
            /\s*\[[^\]]*(remaster|version|edition|mix|live)[^\]]*\]\s*/gi,
            " ",
        )
        .replace(/\s+/g, " ")
        .trim();
}

function normalizeTrackTitleForMatch(title: string): string {
    return normalizeForMatching(stripTrackVersionSuffix(title));
}

function parseSimilarityValue(value: number | string | undefined): number {
    const parsed =
        typeof value === "string" ? Number.parseFloat(value) : (value ?? 0);
    return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 0;
}

function parseSuggestion(value: unknown) {
    const parsed = suggestionSchema.safeParse(value);
    if (!parsed.success) return [];
    const { name, artist, match, url } = parsed.data;
    const artistName = typeof artist === "string" ? artist : artist?.name;
    const displayArtist = artistName?.trim() ?? "Unknown artist";
    const primaryArtist = extractPrimaryArtist(displayArtist);
    return [
        {
            title: name,
            artist: displayArtist,
            similarity: parseSimilarityValue(match),
            lastFmUrl: url,
            primaryArtist,
            normalizedTitle: normalizeTrackTitleForMatch(name),
            normalizedArtist: normalizeArtistName(primaryArtist),
        },
    ];
}

/** Normalized provider entry shared by candidate selection and scoring. */
export type TrackSuggestion = ReturnType<typeof parseSuggestion>[number];

/** Validate provider and cached suggestions within the same request limit. */
export function parseTrackSuggestions(value: unknown): TrackSuggestion[] {
    if (!Array.isArray(value)) return [];
    return value.slice(0, TRACK_RECOMMENDATION_LIMIT).flatMap(parseSuggestion);
}

function prepareCandidate(track: Recording): PreparedCandidate {
    return {
        track,
        normalizedTitle: normalizeTrackTitleForMatch(track.title),
        normalizedArtist: normalizeArtistName(track.album.artist.name),
    };
}

// The cleanup of the library drops the vowel signs of Indic scripts and the
// voicing of kana, and then different names look equal.
const KEEP_MARKS = { full_process: false };

/** Replace signs by spaces, but keep the marks that tell names apart. */
function separateWords(name: string): string {
    return name
        .normalize("NFC")
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
        .trim();
}

/** Score two names with fuzzball. Names of symbols only have no words to score. */
function wordScore(
    score: typeof fuzz.ratio,
    wanted: string,
    found: string,
): number {
    if (!hasLettersOrNumbers(wanted) || !hasLettersOrNumbers(found))
        return calculateSimilarity(wanted, found);
    return score(separateWords(wanted), separateWords(found), KEEP_MARKS) / 100;
}

function scoreCandidate(keys: MatchKeys, candidate: PreparedCandidate) {
    const titleFuzz = wordScore(
        fuzz.token_set_ratio,
        keys.normalizedTitle,
        candidate.normalizedTitle,
    );
    if (titleFuzz < 0.45) return null;
    const artistFuzz = wordScore(
        fuzz.ratio,
        keys.normalizedArtist,
        candidate.normalizedArtist,
    );
    if (artistFuzz < 0.35) return null;
    const titleScore = Math.max(
        titleFuzz,
        calculateSimilarity(keys.normalizedTitle, candidate.normalizedTitle),
    );
    const artistScore = Math.max(
        artistFuzz,
        calculateSimilarity(keys.normalizedArtist, candidate.normalizedArtist),
    );
    let finalScore = titleScore * 0.72 + artistScore * 0.28;
    if (titleScore < 0.6) finalScore -= 0.15;
    if (artistScore < 0.5) finalScore -= 0.2;
    return {
        track: candidate.track,
        titleScore,
        artistScore,
        finalScore: Math.max(0, Math.min(1, finalScore)),
    };
}

function bestUnusedCandidate(
    keys: MatchKeys,
    candidates: readonly PreparedCandidate[],
    used: ReadonlySet<string>,
) {
    let best: ReturnType<typeof scoreCandidate> = null;
    for (const candidate of candidates) {
        if (used.has(candidate.track.id)) continue;
        const score = scoreCandidate(keys, candidate);
        // Keep the first equally ranked recording in database order.
        if (!score || (best && score.finalScore <= best.finalScore)) continue;
        best = score;
        if (best.finalScore === 1) break;
    }
    if (
        !best ||
        best.finalScore < 0.72 ||
        best.titleScore < 0.62 ||
        best.artistScore < 0.55
    )
        return null;
    return best;
}

function matchSuggestion(
    suggestion: TrackSuggestion,
    candidates: readonly PreparedCandidate[],
    used: Set<string>,
) {
    const match = bestUnusedCandidate(suggestion, candidates, used);
    if (!match)
        return {
            title: suggestion.title,
            artist: suggestion.artist || "Unknown",
            inLibrary: false,
            similarity: suggestion.similarity,
            matchConfidence: 0,
            lastFmUrl: suggestion.lastFmUrl,
        };
    used.add(match.track.id);
    return {
        ...withNumericFileSize(match.track),
        inLibrary: true,
        similarity: suggestion.similarity,
        matchConfidence: Math.round(match.finalScore * 100),
        titleSimilarity: Number(match.titleScore.toFixed(2)),
        artistSimilarity: Number(match.artistScore.toFixed(2)),
    };
}

/** Assign each visible recording at most once in provider order. */
export function matchTrackSuggestions(
    suggestions: readonly TrackSuggestion[],
    rows: readonly Recording[],
) {
    const candidates = rows.map(prepareCandidate);
    const used = new Set<string>();
    return suggestions.map((suggestion) =>
        matchSuggestion(suggestion, candidates, used),
    );
}
