/**
 * Mood Bucket Service
 *
 * Handles pre-computed mood assignments for fast mood mix generation.
 * Tracks are assigned to mood buckets during audio analysis, enabling
 * instant mood mix generation through simple database lookups.
 */

import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { getRuntimeDrainSignal } from "../utils/runtimeLifecycle";
import { withPrismaRetry } from "../utils/prismaRetry";
import { logger } from "../utils/logger";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { prisma } from "../utils/db";
import { applyArtistCap } from "./programmaticPlaylistArtistCap";
import { sampleUniform } from "./artistSlotAllocation";
import { separateArtists } from "../utils/separateArtists";

// Mood configuration with scoring rules
// Primary = uses ML mood predictions (enhanced mode)
// Fallback = uses basic audio features (standard mode)
export const MOOD_CONFIG = {
    happy: {
        name: "Happy & Upbeat",
        color: "from-yellow-400 to-orange-500",
        icon: "Smile",
        moodTagKeywords: ["happy", "upbeat", "cheerful", "joyful", "positive"],
        // Primary: ML mood prediction
        primary: { moodHappy: { min: 0.5 }, moodSad: { max: 0.4 } },
        // Fallback: basic audio features
        fallback: { valence: { min: 0.6 }, energy: { min: 0.5 } },
    },
    sad: {
        name: "Melancholic",
        color: "from-blue-600 to-indigo-700",
        icon: "CloudRain",
        moodTagKeywords: ["sad", "melancholic", "melancholy", "dark", "somber"],
        primary: { moodSad: { min: 0.5 }, moodHappy: { max: 0.4 } },
        fallback: { valence: { max: 0.35 }, keyScale: "minor" },
    },
    chill: {
        name: "Chill & Relaxed",
        color: "from-teal-400 to-cyan-500",
        icon: "Wind",
        moodTagKeywords: ["relaxed", "chill", "calm", "mellow"],
        primary: { moodRelaxed: { min: 0.5 }, moodAggressive: { max: 0.3 } },
        fallback: { energy: { max: 0.5 }, arousal: { max: 0.5 } },
    },
    energetic: {
        name: "High Energy",
        color: "from-red-500 to-orange-600",
        icon: "Zap",
        moodTagKeywords: ["energetic", "powerful", "exciting"],
        primary: { arousal: { min: 0.6 }, energy: { min: 0.7 } },
        fallback: { bpm: { min: 120 }, energy: { min: 0.7 } },
    },
    party: {
        name: "Dance Party",
        color: "from-pink-500 to-rose-600",
        icon: "PartyPopper",
        moodTagKeywords: ["party", "danceable", "groovy"],
        primary: { moodParty: { min: 0.5 }, danceability: { min: 0.6 } },
        fallback: { danceability: { min: 0.7 }, energy: { min: 0.6 } },
    },
    focus: {
        name: "Focus Mode",
        color: "from-purple-600 to-violet-700",
        icon: "Brain",
        moodTagKeywords: ["instrumental"],
        primary: { instrumentalness: { min: 0.5 }, moodRelaxed: { min: 0.3 } },
        fallback: {
            instrumentalness: { min: 0.5 },
            energy: { min: 0.2, max: 0.6 },
        },
    },
    melancholy: {
        name: "Deep Feels",
        color: "from-gray-700 to-slate-800",
        icon: "Moon",
        moodTagKeywords: ["sad", "melancholic", "emotional", "dark"],
        primary: { moodSad: { min: 0.4 }, valence: { max: 0.4 } },
        fallback: { valence: { max: 0.35 }, keyScale: "minor" },
    },
    aggressive: {
        name: "Intense",
        color: "from-red-700 to-gray-900",
        icon: "Flame",
        moodTagKeywords: ["aggressive", "angry", "intense"],
        // Aggressive is noisy as a standalone model output.
        // Require corroborating high-energy/high-arousal signals and low relaxed score.
        primary: {
            moodAggressive: { min: 0.6 },
            energy: { min: 0.55 },
            arousal: { min: 0.55 },
            moodRelaxed: { max: 0.45 },
        },
        fallback: {
            energy: { min: 0.75 },
            arousal: { min: 0.65 },
            moodRelaxed: { max: 0.45 },
        },
    },
    acoustic: {
        name: "Acoustic Vibes",
        color: "from-amber-500 to-yellow-600",
        icon: "Guitar",
        moodTagKeywords: ["acoustic"],
        primary: { moodAcoustic: { min: 0.5 }, moodElectronic: { max: 0.4 } },
        fallback: {
            acousticness: { min: 0.6 },
            energy: { min: 0.3, max: 0.6 },
        },
    },
} as const;

export type MoodType = keyof typeof MOOD_CONFIG;
export const VALID_MOODS = Object.keys(MOOD_CONFIG) as MoodType[];
const RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX = "2.1b6-enhanced-v3";

// Minimum MoodBucket.score treated as a qualifying assignment. Single source
// of truth so this threshold can't drift between consumers: the mood-mix
// pool query below, GET /api/vibe/moods, and the journey mood-centroid pool
// query all import this rather than hardcoding 0.5 locally.
export const MOOD_BUCKET_MIN_SCORE = 0.5;

// Mood gradient colors for mix display
const MOOD_GRADIENTS: Record<MoodType, string> = {
    happy: "linear-gradient(to bottom, rgba(217, 119, 6, 0.5), rgba(161, 98, 7, 0.4), rgba(68, 64, 60, 0.4))",
    sad: "linear-gradient(to bottom, rgba(30, 58, 138, 0.6), rgba(88, 28, 135, 0.5), rgba(15, 23, 42, 0.4))",
    chill: "linear-gradient(to bottom, rgba(17, 94, 89, 0.6), rgba(22, 78, 99, 0.5), rgba(15, 23, 42, 0.4))",
    energetic:
        "linear-gradient(to bottom, rgba(153, 27, 27, 0.6), rgba(124, 45, 18, 0.5), rgba(68, 64, 60, 0.4))",
    party: "linear-gradient(to bottom, rgba(162, 28, 175, 0.6), rgba(131, 24, 67, 0.5), rgba(59, 7, 100, 0.4))",
    focus: "linear-gradient(to bottom, rgba(91, 33, 182, 0.6), rgba(88, 28, 135, 0.5), rgba(15, 23, 42, 0.4))",
    melancholy:
        "linear-gradient(to bottom, rgba(51, 65, 85, 0.6), rgba(30, 58, 138, 0.5), rgba(17, 24, 39, 0.4))",
    aggressive:
        "linear-gradient(to bottom, rgba(69, 10, 10, 0.7), rgba(17, 24, 39, 0.6), rgba(0, 0, 0, 0.5))",
    acoustic:
        "linear-gradient(to bottom, rgba(146, 64, 14, 0.6), rgba(124, 45, 18, 0.5), rgba(68, 64, 60, 0.4))",
};

const log = logger.child("MoodBucket");
const PAGE_SIZE = 100;
const MAX_BACKFILL_PAGES = 100_000;
const activeAnalysis = {
    ...TRACK_BROWSE_WHERE,
    removedAt: null,
    analysisStatus: "completed",
} satisfies Prisma.TrackWhereInput;

const trackIdSchema = z.string().refine((id) => id.trim().length > 0);
const analysisSchema = z.object({
    id: trackIdSchema,
    analysisStatus: z.literal("completed"),
    analyzedAt: z.date().nullable(),
    analysisMode: z.string().nullable(),
    analysisVersion: z.string().nullable(),
    moodHappy: z.number().nullable(),
    moodSad: z.number().nullable(),
    moodRelaxed: z.number().nullable(),
    moodAggressive: z.number().nullable(),
    moodParty: z.number().nullable(),
    moodAcoustic: z.number().nullable(),
    moodElectronic: z.number().nullable(),
    valence: z.number().nullable(),
    energy: z.number().nullable(),
    arousal: z.number().nullable(),
    danceability: z.number().nullable(),
    acousticness: z.number().nullable(),
    instrumentalness: z.number().nullable(),
    bpm: z.number().nullable(),
    keyScale: z.string().nullable(),
    moodTags: z.array(z.string()),
});
type Analysis = z.infer<typeof analysisSchema>;
type TrackWithAnalysis = Omit<Analysis, "analysisStatus" | "analyzedAt">;
const analysisFields = {
    id: true,
    analysisStatus: true,
    analyzedAt: true,
    analysisMode: true,
    analysisVersion: true,
    moodHappy: true,
    moodSad: true,
    moodRelaxed: true,
    moodAggressive: true,
    moodParty: true,
    moodAcoustic: true,
    moodElectronic: true,
    valence: true,
    energy: true,
    arousal: true,
    danceability: true,
    acousticness: true,
    instrumentalness: true,
    bpm: true,
    keyScale: true,
    moodTags: true,
} satisfies Prisma.TrackSelect & Record<keyof Analysis, true>;

function checkTrackId(id: string): void {
    if (!trackIdSchema.safeParse(id).success)
        throw new Error("Invalid track identity");
}

function parseAnalysis(row: unknown, expectedId?: string): Analysis {
    const result = analysisSchema.safeParse(row);
    if (
        !result.success ||
        (expectedId !== undefined && result.data.id !== expectedId)
    ) {
        throw new Error("Invalid track analysis");
    }
    return result.data;
}

function readAnalysis(trackId: string, signal: AbortSignal) {
    return withPrismaRetry(
        "assignTrackToMoods.track.findUnique",
        () =>
            prisma.track.findUnique({
                where: { ...activeAnalysis, id: trackId },
                select: analysisFields,
            }),
        { signal, unknownRequest: "engine-only" },
    );
}

async function readAnalysisPage(
    after: string | undefined,
    take: number,
    signal: AbortSignal,
): Promise<Analysis[]> {
    const rows = await withPrismaRetry(
        "backfillAllTracks.track.findMany",
        () =>
            prisma.track.findMany({
                where: {
                    ...activeAnalysis,
                    ...(after ? { id: { gt: after } } : {}),
                },
                orderBy: { id: "asc" },
                take,
                select: analysisFields,
            }),
        { signal, unknownRequest: "engine-only" },
    );
    if (rows.length > take) throw new Error("Invalid track page");
    const tracks = rows.map((row) => parseAnalysis(row));
    const seen = new Set(tracks.map(({ id }) => id));
    if (seen.size !== tracks.length || (after && seen.has(after))) {
        throw new Error("Mood backfill did not advance");
    }
    return tracks;
}

async function writeScores(
    tx: Prisma.TransactionClient,
    trackId: string,
    scores: Record<MoodType, number>,
    signal: AbortSignal,
) {
    const assigned: MoodType[] = [];
    const empty: MoodType[] = [];
    for (const mood of VALID_MOODS) {
        const score = scores[mood];
        if (score === 0) {
            empty.push(mood);
            continue;
        }
        signal.throwIfAborted();
        await tx.moodBucket.upsert({
            where: { trackId_mood: { trackId, mood } },
            create: { trackId, mood, score },
            update: { score },
        });
        assigned.push(mood);
    }
    if (empty.length > 0) {
        signal.throwIfAborted();
        await tx.moodBucket.deleteMany({
            where: { trackId, mood: { in: empty } },
        });
    }
    return assigned;
}

async function lockCurrentAnalysis(
    tx: Prisma.TransactionClient,
    track: Analysis,
    signal: AbortSignal,
): Promise<boolean> {
    // Serialize even disjoint mood writes on the parent track. Prisma cannot
    // express a row lock. The lock also holds off reanalysis until commit.
    const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Track" WHERE id = ${track.id} FOR NO KEY UPDATE
    `;
    signal.throwIfAborted();
    if (rows.length !== 1 || rows[0]?.id !== track.id) return false;
    const current = await tx.track.findUnique({
        where: { ...activeAnalysis, id: track.id },
        select: analysisFields,
    });
    signal.throwIfAborted();
    // Compare the inputs too. A title edit changes updatedAt, and two
    // analyses can finish within one tick of the analysis clock.
    return !!current && isDeepStrictEqual(parseAnalysis(current), track);
}

async function commitScores(
    track: Analysis,
    scores: Record<MoodType, number>,
    signal: AbortSignal,
): Promise<string[]> {
    signal.throwIfAborted();
    return prisma.$transaction(async (tx) => {
        signal.throwIfAborted();
        if (!(await lockCurrentAnalysis(tx, track, signal))) {
            log.debug("Skipped mood assignment for a changed analysis");
            return [];
        }
        const assigned = await writeScores(tx, track.id, scores, signal);
        signal.throwIfAborted();
        return assigned;
    });
}

/**
 * Represents the MoodBucketService class.
 */
export class MoodBucketService {
    private readonly MAX_TRACKS_PER_ARTIST = 2;
    private readonly MAX_RELAXED_TRACKS_PER_ARTIST = 4;
    // Deliberately stricter than the journey pool's MIN_MOOD_BUCKET_TRACKS (5,
    // routes/vibe.ts) — a mood mix still has to survive per-artist diversity
    // capping down to a usable playlist, so its source pool needs more headroom.
    private readonly MOOD_MIX_MIN_POOL_TRACKS = 8;

    /** Assign moods once for the active analysis of one track. */
    async assignTrackToMoods(trackId: string): Promise<string[]> {
        checkTrackId(trackId);
        const signal = getRuntimeDrainSignal();
        const row = await readAnalysis(trackId, signal);
        signal.throwIfAborted();
        if (!row || row.analysisStatus !== "completed") return [];
        const track = parseAnalysis(row, trackId);
        return commitScores(track, this.calculateMoodScores(track), signal);
    }

    /**
     * Calculate mood scores for a track based on its audio features
     * Returns a score 0-1 for each mood (0 = not matching, 1 = perfect match)
     */
    calculateMoodScores(track: TrackWithAnalysis): Record<MoodType, number> {
        const isEnhanced =
            track.analysisMode === "enhanced" &&
            track.analysisVersion?.startsWith(
                RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX,
            ) === true;
        const scores: Record<MoodType, number> = {
            happy: 0,
            sad: 0,
            chill: 0,
            energetic: 0,
            party: 0,
            focus: 0,
            melancholy: 0,
            aggressive: 0,
            acoustic: 0,
        };

        // Check if we have individual mood fields OR moodTags
        const hasIndividualMoods =
            track.moodHappy !== null || track.moodSad !== null;
        const hasMoodTags = track.moodTags && track.moodTags.length > 0;

        // If we have moodTags but no individual mood fields, parse moodTags
        if (!hasIndividualMoods && hasMoodTags) {
            return this.calculateMoodScoresFromTags(track.moodTags);
        }

        // Otherwise use original logic
        for (const [mood, config] of Object.entries(MOOD_CONFIG)) {
            const rules = isEnhanced ? config.primary : config.fallback;
            const score = this.evaluateMoodRules(track, rules);
            scores[mood as MoodType] = score;
        }

        return scores;
    }

    /**
     * Calculate mood scores from moodTags array
     * Used when individual mood fields are not populated
     */
    private calculateMoodScoresFromTags(
        moodTags: string[],
    ): Record<MoodType, number> {
        const scores: Record<MoodType, number> = {
            happy: 0,
            sad: 0,
            chill: 0,
            energetic: 0,
            party: 0,
            focus: 0,
            melancholy: 0,
            aggressive: 0,
            acoustic: 0,
        };

        const normalizedTags = moodTags.map((tag) => tag.toLowerCase());

        for (const [mood, config] of Object.entries(MOOD_CONFIG)) {
            const keywords = config.moodTagKeywords;
            let matchCount = 0;

            for (const keyword of keywords) {
                if (normalizedTags.includes(keyword)) {
                    matchCount++;
                }
            }

            if (matchCount > 0) {
                scores[mood as MoodType] = Math.min(
                    1.0,
                    0.3 + (matchCount - 1) * 0.2,
                );
            }
        }

        return scores;
    }

    /**
     * Evaluate mood rules against track features
     * Returns a score 0-1 based on how well the track matches the rules
     */
    private evaluateMoodRules(
        track: TrackWithAnalysis,
        rules: Record<string, any>,
    ): number {
        let totalScore = 0;
        let ruleCount = 0;

        for (const [field, constraints] of Object.entries(rules)) {
            const value = track[field as keyof TrackWithAnalysis];

            // Skip if value is null
            if (value === null || value === undefined) {
                continue;
            }

            ruleCount++;

            // Handle string equality (e.g., keyScale: "minor")
            if (typeof constraints === "string") {
                totalScore += value === constraints ? 1 : 0;
                continue;
            }

            // Handle numeric range constraints
            const numValue = value as number;
            const { min, max } = constraints as { min?: number; max?: number };

            // Calculate how well the value matches the constraint
            let fieldScore = 0;

            if (min !== undefined && max !== undefined) {
                // Range constraint - value should be between min and max
                if (numValue >= min && numValue <= max) {
                    // Perfect match in range
                    fieldScore = 1;
                } else if (numValue < min) {
                    // Below range - linearly decrease score
                    fieldScore = Math.max(0, 1 - (min - numValue) * 2);
                } else {
                    // Above range - linearly decrease score
                    fieldScore = Math.max(0, 1 - (numValue - max) * 2);
                }
            } else if (min !== undefined) {
                // Minimum constraint - higher is better
                if (numValue >= min) {
                    // Score increases with value above threshold
                    fieldScore = Math.min(1, 0.5 + (numValue - min) * 0.5);
                } else {
                    // Below minimum - partial credit
                    fieldScore = Math.max(0, (numValue / min) * 0.5);
                }
            } else if (max !== undefined) {
                // Maximum constraint - lower is better
                if (numValue <= max) {
                    // Score increases as value decreases below threshold
                    fieldScore = Math.min(1, 0.5 + (max - numValue) * 0.5);
                } else {
                    // Above maximum - partial credit
                    fieldScore = Math.max(
                        0,
                        ((1 - numValue) / (1 - max)) * 0.5,
                    );
                }
            }

            totalScore += fieldScore;
        }

        // No rules matched (missing data)
        if (ruleCount === 0) return 0;

        // Average score across all rules, with minimum threshold
        const avgScore = totalScore / ruleCount;

        // Only assign to mood if score is above 0.5 threshold
        return avgScore >= 0.5 ? avgScore : 0;
    }

    /**
     * Get mood presets with track counts for the UI
     */
    async getMoodPresets(): Promise<
        {
            id: string;
            name: string;
            color: string;
            icon: string;
            trackCount: number;
        }[]
    > {
        // Count tracks per mood in parallel
        const countPromises = VALID_MOODS.map(async (mood) => {
            const count = await prisma.moodBucket.count({
                where: {
                    mood,
                    score: { gte: MOOD_BUCKET_MIN_SCORE },
                    track: { removedAt: null, ...TRACK_BROWSE_WHERE },
                },
            });
            const config = MOOD_CONFIG[mood];
            return {
                id: mood,
                name: config.name,
                color: config.color,
                icon: config.icon,
                trackCount: count,
            };
        });

        return Promise.all(countPromises);
    }

    /**
     * Get a mood mix for a specific mood
     * Fast lookup from pre-computed MoodBucket table
     */
    async getMoodMix(
        mood: MoodType,
        limit: number = 15,
    ): Promise<{
        id: string;
        mood: string;
        name: string;
        description: string;
        trackIds: string[];
        coverUrls: string[];
        trackCount: number;
        color: string;
    } | null> {
        if (!VALID_MOODS.includes(mood)) {
            throw new Error(`Invalid mood: ${mood}`);
        }

        const config = MOOD_CONFIG[mood];

        // Get qualifying tracks for this mood and sample the pool. The
        // previous top-100-by-score pool was deterministic and
        // score-clustered -- one artist's sound profile could own a mood
        // bucket every time (GH #46). A wider score band sampled
        // uniformly keeps quality while varying composition.
        const moodBuckets = await prisma.moodBucket.findMany({
            where: {
                mood,
                score: { gte: MOOD_BUCKET_MIN_SCORE },
                track: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
            },
            select: { trackId: true, score: true },
            orderBy: { score: "desc" },
            take: 500, // Quality band to sample from
        });

        if (moodBuckets.length < this.MOOD_MIX_MIN_POOL_TRACKS) {
            logger.debug(
                `[MoodBucket] Not enough tracks for mood ${mood}: ${moodBuckets.length}`,
            );
            return null;
        }

        // Uniformly sample the candidate pool (random order), then apply
        // artist diversity before final selection.
        const sampledBuckets = sampleUniform(moodBuckets, 100);
        const pooledIds = sampledBuckets.map((bucket) => bucket.trackId);

        // Load the entire candidate pool with artist IDs so diversity caps can be enforced.
        const tracks = await prisma.track.findMany({
            where: {
                ...TRACK_VISIBLE_WHERE,
                ...TRACK_BROWSE_WHERE,
                id: { in: pooledIds },
            },
            select: {
                id: true,
                album: {
                    select: {
                        coverUrl: true,
                        artist: { select: { id: true } },
                    },
                },
            },
        });

        // Preserve randomized pool order after DB load.
        const orderedTracks = pooledIds
            .map((id) => tracks.find((t) => t.id === id))
            .filter((track) => track !== undefined);

        const selectedTracks = separateArtists(
            applyArtistCap(orderedTracks, {
                maxPerArtist: this.MAX_TRACKS_PER_ARTIST,
                targetCount: limit,
                preserveInputOrder: true,
                fallback: {
                    enabled: true,
                    maxRelaxedPerArtist: this.MAX_RELAXED_TRACKS_PER_ARTIST,
                    refillFromExcludedAfterMaxRelaxation: true,
                },
            }),
            (t) => t.album.artist.id,
        );

        const coverUrls = selectedTracks
            .filter((t) => t.album.coverUrl)
            .slice(0, 4)
            .map((t) => t.album.coverUrl!);

        const timestamp = Date.now();
        return {
            id: `mood-${mood}-${timestamp}`,
            mood,
            name: `${config.name} Mix`,
            description: `Tracks that match your ${config.name.toLowerCase()} vibe`,
            trackIds: selectedTracks.map((t) => t.id),
            coverUrls,
            trackCount: selectedTracks.length,
            color: MOOD_GRADIENTS[mood],
        };
    }

    /**
     * Save a mood mix as the user's active mood mix
     * Returns the saved mix for immediate UI update
     */
    async saveUserMoodMix(
        userId: string,
        mood: MoodType,
        limit: number = 15,
    ): Promise<{
        id: string;
        mood: string;
        name: string;
        description: string;
        trackIds: string[];
        coverUrls: string[];
        trackCount: number;
        color: string;
        generatedAt: string;
    } | null> {
        // Generate a fresh mix
        const mix = await this.getMoodMix(mood, limit);
        if (!mix) return null;

        const config = MOOD_CONFIG[mood];
        const generatedAt = new Date();

        // Upsert the user's mood mix
        await prisma.userMoodMix.upsert({
            where: { userId },
            create: {
                userId,
                mood,
                trackIds: mix.trackIds,
                coverUrls: mix.coverUrls,
                generatedAt,
            },
            update: {
                mood,
                trackIds: mix.trackIds,
                coverUrls: mix.coverUrls,
                generatedAt,
            },
        });

        logger.debug(
            `[MoodBucket] Saved ${mood} mix for user ${userId} (${mix.trackCount} tracks)`,
        );

        // Return with user-specific naming
        return {
            id: `your-mood-mix-${generatedAt.getTime()}`,
            mood,
            name: `Your ${config.name} Mix`,
            description: `Based on your ${config.name.toLowerCase()} preferences`,
            trackIds: mix.trackIds,
            coverUrls: mix.coverUrls,
            trackCount: mix.trackCount,
            color: MOOD_GRADIENTS[mood],
            generatedAt: generatedAt.toISOString(),
        };
    }

    /**
     * Get user's current saved mood mix for display on home page
     */
    async getUserMoodMix(userId: string): Promise<{
        id: string;
        type: string;
        mood: string;
        name: string;
        description: string;
        trackIds: string[];
        coverUrls: string[];
        trackCount: number;
        color: string;
    } | null> {
        const userMix = await prisma.userMoodMix.findUnique({
            where: { userId },
        });

        if (!userMix) return null;

        const mood = userMix.mood as MoodType;
        if (!VALID_MOODS.includes(mood)) return null;

        const config = MOOD_CONFIG[mood];

        return {
            id: `your-mood-mix-${userMix.generatedAt.getTime()}`,
            type: "mood",
            mood,
            name: `Your ${config.name} Mix`,
            description: `Based on your ${config.name.toLowerCase()} preferences`,
            trackIds: userMix.trackIds,
            coverUrls: userMix.coverUrls,
            trackCount: userMix.trackIds.length,
            color: MOOD_GRADIENTS[mood],
        };
    }

    /** Refresh analyzed tracks in stable ID order, one transaction per track. */
    async backfillAllTracks(
        batchSize: number = PAGE_SIZE,
    ): Promise<{ processed: number; assigned: number }> {
        if (!Number.isSafeInteger(batchSize) || batchSize < 1)
            throw new RangeError("Invalid mood backfill page size");
        const take = Math.min(batchSize, PAGE_SIZE);
        const signal = getRuntimeDrainSignal();
        const totals = { processed: 0, assigned: 0 };
        let after: string | undefined;
        for (let page = 0; page < MAX_BACKFILL_PAGES; page++) {
            const tracks = await readAnalysisPage(after, take, signal);
            signal.throwIfAborted();
            for (const track of tracks) {
                const moods = await commitScores(
                    track,
                    this.calculateMoodScores(track),
                    signal,
                );
                signal.throwIfAborted();
                totals.processed++;
                totals.assigned += moods.length;
                after = track.id;
            }
            log.debug("Mood backfill progress", { ...totals });
            if (tracks.length < take) return totals;
        }
        if ((await readAnalysisPage(after, 1, signal)).length)
            throw new Error("Mood backfill exceeded its page limit");
        return totals;
    }

    /** Remove assignments once. A lost reply must not erase replacement scores. */
    async clearTrackMoods(trackId: string): Promise<void> {
        checkTrackId(trackId);
        getRuntimeDrainSignal().throwIfAborted();
        await prisma.moodBucket.deleteMany({ where: { trackId } });
    }
}

/** Shared mood assignment and mix service. */
export const moodBucketService = new MoodBucketService();
