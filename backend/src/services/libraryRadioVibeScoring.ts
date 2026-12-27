/** Ranks analyzed songs by how much they sound like one source song. */
import { hasReliableEnhancedAnalysis } from "../utils/libraryRadioPredicates";
import { logger } from "../utils/logger";
import {
    buildFeatureVector,
    computeTagBonus,
    cosineSimilarity,
} from "./radioVibeEngine";

/** Enhanced analysis is more precise, so a lower score is still a match. */
const ENHANCED_MATCH_THRESHOLD = 0.4;
const STANDARD_MATCH_THRESHOLD = 0.5;

/** Columns that the comparison of two songs reads. */
export const vibeFeatureSelect = {
    id: true,
    bpm: true,
    energy: true,
    valence: true,
    arousal: true,
    danceability: true,
    keyScale: true,
    moodTags: true,
    lastfmTags: true,
    essentiaGenres: true,
    instrumentalness: true,
    // Enhanced mode fields (all 7 ML mood predictions)
    moodHappy: true,
    moodSad: true,
    moodRelaxed: true,
    moodAggressive: true,
    moodParty: true,
    moodAcoustic: true,
    moodElectronic: true,
    danceabilityMl: true,
    analysisMode: true,
    analysisVersion: true,
} as const;

/** The compared fields that this module reads itself. */
interface VibeTrack {
    id: string;
    lastfmTags: string[];
    essentiaGenres: string[];
    analysisMode: string | null;
    analysisVersion: string | null;
}

interface VibeMatch {
    id: string;
    score: number;
    enhanced: boolean;
}

/** Whether the song has analysis from the reliable enhanced model. */
export const isEnhanced = (
    track: Pick<VibeTrack, "analysisMode" | "analysisVersion">,
): boolean =>
    hasReliableEnhancedAnalysis(track.analysisMode, track.analysisVersion);

/** Score from 0 to 1: 95% cosine similarity, plus up to 5% for shared tags. */
function scoreMatch(
    source: VibeTrack,
    sourceVector: number[],
    track: VibeTrack,
): number {
    const similarity = cosineSimilarity(
        sourceVector,
        buildFeatureVector(track),
    );
    const tagBonus = computeTagBonus(
        source.lastfmTags || [],
        source.essentiaGenres || [],
        track.lastfmTags || [],
        track.essentiaGenres || [],
    );
    return Math.max(0, Math.min(1, similarity * 0.95 + tagBonus));
}

function logMatches(matches: VibeMatch[], threshold: number): void {
    const enhancedCount = matches.filter((match) => match.enhanced).length;
    logger.debug(
        `[Radio:vibe] Audio matching found ${matches.length} tracks (>${threshold * 100}% similarity)`,
    );
    logger.debug(
        `[Radio:vibe] Enhanced matches: ${enhancedCount}, Standard matches: ${matches.length - enhancedCount}`,
    );
    if (matches.length === 0) return;
    const [top] = matches;
    logger.debug(
        `[Radio:vibe] Top match score: ${top.score.toFixed(2)} (${top.enhanced ? "enhanced" : "standard"})`,
    );
}

/** Ids of the songs that sound like the source, best match first. */
export function rankVibeMatches(
    source: VibeTrack,
    candidates: VibeTrack[],
): string[] {
    const sourceVector = buildFeatureVector(source);
    const sourceIsEnhanced = isEnhanced(source);
    const threshold = sourceIsEnhanced
        ? ENHANCED_MATCH_THRESHOLD
        : STANDARD_MATCH_THRESHOLD;
    const matches = candidates
        .map((track) => ({
            id: track.id,
            score: scoreMatch(source, sourceVector, track),
            enhanced: sourceIsEnhanced && isEnhanced(track),
        }))
        .filter((match) => match.score > threshold)
        .sort((a, b) => b.score - a.score);
    logMatches(matches, threshold);
    return matches.map((match) => match.id);
}
