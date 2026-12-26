import { subWeeks } from "date-fns";
import { logger } from "../../utils/logger";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { shuffleArray } from "../../utils/shuffle";
import { discoverySeeding } from "../discovery";
import { getArtistTopAlbums, getGenreTopAlbums } from "../musicData/topMusic";
import { checkAlbum, type AlbumCheck } from "./albumCheck";
import { getSimilarArtists } from "../musicData/similarArtists";
import { musicBrainzService } from "../musicbrainz";
import { CandidateSelectionService } from "./candidateSelection";
import { getTierFromSimilarity, TIER_DISTRIBUTION } from "./helpers";
import { discoverWeeklyPrisma } from "./state";
import type {
    ArtistLibraryMembership,
    RecommendedAlbum,
    SeedArtist,
} from "./types";

/** Identity of an artist without an id, as in the library check. */
const nameKey = (name: unknown): string =>
    typeof name === "string" ? name.trim().toLowerCase() : "";

type ArtistTier = "high" | "medium" | "explore";

/** State that the picks of one run share. */
interface PickRun {
    userId: string;
    seenAlbums: Set<string>;
    /** Lower-case names and ids of artists that already have an album. */
    seenArtists: Set<string>;
    membership: ArtistLibraryMembership;
}

const matchScore = (artist: any): number =>
    typeof artist.match === "number" ? artist.match : 0;

/** Sort similar artists into tiers, each in a new order every week. */
function groupByTier(artists: readonly any[]): Record<ArtistTier, any[]> {
    const within = (from: number, below: number) =>
        artists.filter((artist) => {
            const score = matchScore(artist);
            return score >= from && score < below;
        });
    const tiers = {
        high: shuffleArray(within(0.7, Infinity)),
        medium: shuffleArray(within(0.5, 0.7)),
        explore: shuffleArray(within(0.3, 0.5)),
    };
    logger.debug(
        `   Available: ${tiers.high.length} high, ${tiers.medium.length} medium, ${tiers.explore.length} explore`,
    );
    return tiers;
}

/** Albums and artists that a batch already tried, the failed one included. */
async function readAttempts(batchId: string, failed: any) {
    const jobs = await discoverWeeklyPrisma.downloadJob.findMany({
        where: { discoveryBatchId: batchId },
    });
    const artists = [failed, ...jobs.map((job) => job.metadata as any)];
    const mbids = new Set(artists.map((artist) => artist?.artistMbid));
    // Only Last.fm sends ids of similar artists, so names count too.
    const names = new Set(artists.map((artist) => nameKey(artist?.artistName)));
    return {
        albumMbids: new Set(jobs.map((job) => job.targetMbid)),
        isAttempted: ({ name, mbid }: { name: string; mbid?: string | null }) =>
            Boolean(mbid && mbids.has(mbid)) || names.has(nameKey(name)),
    };
}

/** Owns replacement, tag, and tiered recommendation strategies. */
export class RecommendationStrategiesService extends CandidateSelectionService {
    /**
     * Find a replacement album when download fails after all retries.
     * Uses multi-tier fallback prioritizing ARTIST DIVERSITY:
     * - Tier 2: Album from DIFFERENT similar artist (prioritize diversity!)
     * - Tier 3: Another album from SAME artist (last resort fallback)
     */
    async findReplacementAlbum(
        failedJob: any,
        batch: any,
    ): Promise<{
        artistName: string;
        artistMbid?: string;
        albumTitle: string;
        albumMbid: string;
        similarity: number;
    } | null> {
        const metadata = failedJob.metadata as any;

        logger.debug(
            `[Discovery] Finding replacement for: ${metadata?.artistName} - ${metadata?.albumTitle}`,
        );

        const { albumMbids: attemptedMbids, isAttempted } = await readAttempts(
            batch.id,
            metadata,
        );

        // Tier 2: Try album from DIFFERENT similar artist - search ALL seeds with more similar artists
        // IMPORTANT: Never pick same artist twice for diversity!
        logger.debug(
            `[Discovery]   Tier 2: Searching ALL seeds for albums from NEW artists (diversity enforced)`,
        );
        const seeds = await discoverySeeding.getSeedArtists(batch.userId);

        // Search ALL seeds (not just 5) to maximize chances of finding new artists
        for (const seed of seeds) {
            if (!seed.mbid) continue;

            try {
                // Get MORE similar artists per seed (30 instead of 15)
                const similarArtists = await getSimilarArtists(
                    seed.mbid,
                    seed.name,
                    30,
                );

                for (const similar of similarArtists) {
                    // Skip artists we already have in this batch (including the failed artist)
                    if (isAttempted(similar)) continue;

                    // Get more albums to increase chances of finding available one
                    const albums = await getArtistTopAlbums(
                        similar.mbid || "",
                        similar.name,
                        5,
                    );

                    for (const album of albums) {
                        // Get MBID from MusicBrainz
                        const mbAlbum = await musicBrainzService.searchAlbum(
                            album.name,
                            similar.name,
                        );

                        if (mbAlbum && !attemptedMbids.has(mbAlbum.id)) {
                            // Check if artist is already in library (Discovery = NEW artists only!)
                            try {
                                const artistInLibrary =
                                    await this.isArtistInLibrary(
                                        similar.name,
                                        similar.mbid,
                                    );
                                if (artistInLibrary) {
                                    logger.debug(
                                        `[Discovery]   Skipping ${similar.name} - already in library`,
                                    );
                                    continue;
                                }
                            } catch (e: any) {
                                logger.error(
                                    `[Discovery]   isArtistInLibrary error for ${similar.name}: ${e.message}`,
                                );
                                // Continue anyway - assume not in library if check fails
                            }

                            // Check if owned
                            try {
                                const owned =
                                    await discoverySeeding.isAlbumOwned(
                                        mbAlbum.id,
                                        batch.userId,
                                    );
                                if (owned) continue;
                            } catch (e: any) {
                                logger.error(
                                    `[Discovery]   isAlbumOwned error: ${e.message}`,
                                );
                                continue; // Skip on error
                            }

                            // Check if excluded
                            try {
                                const excluded = await this.isAlbumExcluded(
                                    mbAlbum.id,
                                    batch.userId,
                                );
                                if (excluded) continue;
                            } catch (e: any) {
                                logger.error(
                                    `[Discovery]   isAlbumExcluded error: ${e.message}`,
                                );
                                continue; // Skip on error
                            }

                            const check = await this.checkNewArtistAlbum(
                                mbAlbum.id,
                                similar,
                            );
                            const found = {
                                name: similar.name,
                                mbid: check.artistMbid,
                            };
                            if (!check.isUsable || isAttempted(found)) continue;

                            logger.debug(
                                `[Discovery]   Tier 2 replacement found: ${album.name} by ${similar.name} (NEW artist!)`,
                            );
                            return {
                                artistName: similar.name,
                                artistMbid: check.artistMbid || similar.mbid,
                                albumTitle: album.name,
                                albumMbid: mbAlbum.id,
                                similarity: similar.match || 0.5,
                            };
                        }
                    }
                }
            } catch (e) {
                continue;
            }
        }

        // NOTE: Same-artist fallback REMOVED - we enforce strict one-album-per-artist
        // If we can't find a new artist, go straight to library anchor
        return this.findLibraryAnchor(seeds, attemptedMbids);
    }

    /** Tier 3: an album of a seed artist that the user already owns. */
    private async findLibraryAnchor(
        seeds: readonly SeedArtist[],
        attemptedMbids: ReadonlySet<string>,
    ) {
        logger.debug(
            `[Discovery]   No new artists found, using library anchor (diversity enforced)`,
        );
        logger.debug(
            `[Discovery]   Tier 3: Selecting anchor track from user's library (seed artists)`,
        );
        try {
            // Get a random album from seed artists that user already owns
            for (const seed of seeds.slice(0, 5)) {
                const ownedAlbum = await discoverWeeklyPrisma.album.findFirst({
                    where: {
                        artist: {
                            OR: [
                                { mbid: seed.mbid || "___none___" },
                                {
                                    name: {
                                        equals: seed.name,
                                        mode: "insensitive",
                                    },
                                },
                            ],
                        },
                        tracks: { some: {} }, // Has tracks
                    },
                    include: { artist: true },
                });

                if (
                    ownedAlbum &&
                    ownedAlbum.rgMbid &&
                    !attemptedMbids.has(ownedAlbum.rgMbid)
                ) {
                    logger.debug(
                        `[Discovery]   Tier 3 anchor found: ${ownedAlbum.artist.name} - ${ownedAlbum.title} (from library)`,
                    );
                    return {
                        artistName: ownedAlbum.artist.name,
                        artistMbid: ownedAlbum.artist.mbid,
                        albumTitle: ownedAlbum.title,
                        albumMbid: ownedAlbum.rgMbid,
                        similarity: 1.0, // Library = perfect match
                        isLibraryAnchor: true, // Flag so we know not to download
                    } as any;
                }
            }
        } catch (e) {
            logger.debug(
                `[Discovery]   Tier 3 search failed: ${(e as Error).message}`,
            );
        }

        logger.debug(`[Discovery]   No replacement found`);
        return null;
    }

    /**
     * Get user's top genres from listening history
     */
    private async getUserTopGenres(userId: string): Promise<string[]> {
        try {
            // Get recent plays with artist info
            const recentPlays = await discoverWeeklyPrisma.play.findMany({
                where: {
                    userId,
                    playedAt: { gte: subWeeks(new Date(), 12) }, // Last 3 months
                    track: {
                        ...TRACK_VISIBLE_WHERE,
                        ...TRACK_BROWSE_WHERE,
                    },
                },
                include: {
                    track: {
                        include: {
                            album: {
                                include: { artist: true },
                            },
                        },
                    },
                },
                take: 500,
            });

            // Collect genres from artists (stored as tags)
            // MERGE canonical genres + user-added genres
            const genreCounts = new Map<string, number>();

            for (const play of recentPlays) {
                const artist = play.track?.album?.artist;
                if (!artist) continue;

                // Collect canonical genres
                if (artist.genres) {
                    const genres = Array.isArray(artist.genres)
                        ? artist.genres
                        : (artist.genres as string)
                              .split(",")
                              .map((g: string) => g.trim());

                    for (const genre of genres) {
                        if (genre && typeof genre === "string") {
                            genreCounts.set(
                                genre.toLowerCase(),
                                (genreCounts.get(genre.toLowerCase()) || 0) + 1,
                            );
                        }
                    }
                }

                // Also collect user-added genres (metadata override system)
                if (artist.userGenres) {
                    const userGenres = Array.isArray(artist.userGenres)
                        ? artist.userGenres
                        : [];

                    for (const genre of userGenres) {
                        if (genre && typeof genre === "string") {
                            genreCounts.set(
                                genre.toLowerCase(),
                                (genreCounts.get(genre.toLowerCase()) || 0) + 1,
                            );
                        }
                    }
                }
            }

            // Sort by count and return top genres
            return Array.from(genreCounts.entries())
                .sort((a, b) => b[1] - a[1])
                .slice(0, 10)
                .map(([genre]) => genre);
        } catch (error) {
            logger.error("Error getting user genres:", error);
            return [];
        }
    }

    /**
     * TAG EXPLORATION STRATEGY
     * Find albums by the user's top genre tags via Last.fm
     */
    private async tagExplorationStrategy(
        userId: string,
        targetCount: number,
        seenAlbums: Set<string>,
        /** Lower-case names and ids of artists that already have an album. */
        seenArtists: Set<string> = new Set(),
    ): Promise<RecommendedAlbum[]> {
        logger.debug(
            `\n[STRATEGY] Tag Exploration - finding studio albums by genre`,
        );

        const recommendations: RecommendedAlbum[] = [];
        const genres = await this.getUserTopGenres(userId);

        // Patterns to exclude non-studio releases
        const EXCLUDE_PATTERNS = [
            /\blive\b/i,
            /\bep\b$/i,
            /\bacoustic\b/i,
            /\bsession[s]?\b/i,
            /\bcompilation\b/i,
            /\bgreatest\s*hits\b/i,
            /\bbest\s*of\b/i,
            /\bremix(es|ed)?\b/i,
            /\bunplugged\b/i,
            /\bcollection\b/i,
            /\banthology\b/i,
            /\bdemo[s]?\b/i,
        ];

        const isStudioAlbum = (title: string): boolean => {
            return !EXCLUDE_PATTERNS.some((pattern) => pattern.test(title));
        };

        if (genres.length === 0) {
            logger.debug(`   No genres found for user, using fallback tags`);
            genres.push("rock", "indie", "alternative"); // Fallback
        }

        logger.debug(`   User's top genres: ${genres.slice(0, 5).join(", ")}`);

        for (const genre of genres.slice(0, 5)) {
            if (recommendations.length >= targetCount) break;

            try {
                // Popular albums of the genre
                const tagAlbums = await getGenreTopAlbums(genre, 30);

                for (const album of tagAlbums) {
                    if (recommendations.length >= targetCount) break;

                    const artistName =
                        typeof album.artist === "string"
                            ? album.artist
                            : album.artist?.name;
                    if (!artistName || !album.name) continue;
                    if (seenArtists.has(artistName.toLowerCase())) continue;

                    // Skip non-studio albums
                    if (!isStudioAlbum(album.name)) continue;

                    // Get MBID from MusicBrainz
                    const mbAlbum = await musicBrainzService.searchAlbum(
                        album.name,
                        artistName,
                    );
                    if (!mbAlbum || seenAlbums.has(mbAlbum.id)) continue;

                    // Check if owned by MBID
                    const owned = await discoverySeeding.isAlbumOwned(
                        mbAlbum.id,
                        userId,
                    );
                    if (owned) continue;

                    // Check if owned by name (catches MBID mismatches)
                    const ownedByName = await this.isAlbumOwnedByName(
                        artistName,
                        album.name,
                    );
                    if (ownedByName) continue;

                    // Check if album was recently recommended (exclusion period)
                    const excluded = await this.isAlbumExcluded(
                        mbAlbum.id,
                        userId,
                    );
                    if (excluded) continue;

                    // Check if artist is in library (prefer new artists)
                    const inLibrary = await this.isArtistInLibrary(
                        artistName,
                        undefined,
                    );
                    if (inLibrary) continue;

                    const check = await this.checkNewArtistAlbum(mbAlbum.id, {
                        name: artistName,
                    });
                    if (!check.isUsable) continue;
                    if (check.artistMbid && seenArtists.has(check.artistMbid))
                        continue;

                    seenAlbums.add(mbAlbum.id);
                    seenArtists.add(artistName.toLowerCase());
                    if (check.artistMbid) seenArtists.add(check.artistMbid);
                    recommendations.push({
                        artistName,
                        artistMbid: check.artistMbid,
                        albumTitle: album.name,
                        albumMbid: mbAlbum.id,
                        similarity: 0.7, // Tag-based discovery
                        tier: "wildcard",
                    });
                    logger.debug(
                        `   ✓ TAG: ${artistName} - ${album.name} (${genre})`,
                    );
                }
            } catch (error: any) {
                logger.warn(
                    `   Tag search failed for ${genre}: ${error.message}`,
                );
            }
        }

        logger.debug(
            `   Tag exploration found ${recommendations.length} albums`,
        );
        return recommendations;
    }

    /**
     * Whether the library has the artist under the id of a found album. The id
     * also finds an artist that is spelled differently. The Lidarr cleanup can
     * delete files of a discovery artist, so a library artist must not be one.
     */
    private async isKnownById(
        artist: { name: string; mbid?: string | null },
        albumArtistMbid: string | undefined,
    ): Promise<boolean> {
        if (!albumArtistMbid || albumArtistMbid === artist.mbid) return false;
        return this.isArtistInLibrary(artist.name, albumArtistMbid);
    }

    /** Check an album whose artist must be new to the library. */
    private async checkNewArtistAlbum(
        albumMbid: string,
        artist: { name: string; mbid?: string | null },
    ): Promise<AlbumCheck> {
        const check = await checkAlbum(albumMbid, artist.name);
        if (await this.isKnownById(artist, check.artistMbid))
            return { isUsable: false };
        return check;
    }

    private async isNewArtist(run: PickRun, artist: any): Promise<boolean> {
        try {
            return !(await this.isArtistInLibrary(
                artist.name,
                artist.mbid,
                run.membership,
            ));
        } catch {
            return true;
        }
    }

    /** Pick one album per artist until there are enough. */
    private async pickAlbums(
        run: PickRun,
        artists: readonly any[],
        count: number,
        options: { tier?: ArtistTier; allowOwnedArtists?: boolean },
    ): Promise<RecommendedAlbum[]> {
        const picked: RecommendedAlbum[] = [];
        for (const artist of artists) {
            if (picked.length >= count) break;
            const key = artist.name.toLowerCase();
            if (run.seenArtists.has(key)) continue;
            if (
                !options.allowOwnedArtists &&
                !(await this.isNewArtist(run, artist))
            ) {
                logger.debug(`      [SKIP] ${artist.name} - in library`);
                continue;
            }
            const { recommendation } = await this.findValidAlbumForArtist(
                artist,
                run.userId,
                run.seenAlbums,
            );
            if (!recommendation) continue;
            // The id also finds an artist that is spelled differently.
            const mbid = recommendation.artistMbid;
            if (mbid && run.seenArtists.has(mbid)) continue;
            if (
                !options.allowOwnedArtists &&
                (await this.isKnownById(artist, mbid))
            ) {
                // The last pass allows this artist and needs the album.
                run.seenAlbums.delete(recommendation.albumMbid);
                continue;
            }
            run.seenArtists.add(key);
            if (mbid) run.seenArtists.add(mbid);
            const similarity = matchScore(artist);
            const tier = options.tier ?? getTierFromSimilarity(similarity);
            picked.push({ ...recommendation, tier, similarity });
            logger.debug(
                `    ✓ [${tier.toUpperCase()}] ${artist.name} - ${recommendation.albumTitle} (${(similarity * 100).toFixed(0)}%)`,
            );
        }
        return picked;
    }

    /**
     * Main recommendation engine with tier-based selection
     * Combines similar artists (by tier) + genre wildcards for variety
     *
     * Distribution:
     * - 30% HIGH tier (>70% similar)
     * - 40% MEDIUM tier (50-70% similar)
     * - 20% EXPLORE tier (30-50% similar)
     * - 10% WILDCARD (genre tags)
     */
    async findRecommendedAlbumsMultiStrategy(
        seeds: SeedArtist[],
        similarCache: Map<string, any[]>,
        targetCount: number,
        userId: string,
    ): Promise<RecommendedAlbum[]> {
        const seenAlbums = new Set<string>();
        const seenArtists = new Set<string>();
        const recommendations: RecommendedAlbum[] = [];

        logger.debug(`\n[DISCOVERY] Tier-Based Selection`);
        logger.debug(`   Target: ${targetCount} albums`);
        logger.debug(
            `   Distribution: 30% high, 40% medium, 20% explore, 10% wildcard`,
        );

        // Calculate counts for each tier
        const wildcardCount = Math.max(
            1,
            Math.ceil(targetCount * TIER_DISTRIBUTION.wildcard),
        );
        const similarArtistTarget = targetCount - wildcardCount;

        const highCount = Math.ceil(
            similarArtistTarget * (TIER_DISTRIBUTION.high / 0.9),
        );
        const mediumCount = Math.ceil(
            similarArtistTarget * (TIER_DISTRIBUTION.medium / 0.9),
        );
        const exploreCount = similarArtistTarget - highCount - mediumCount;

        logger.debug(
            `   Targets: ${highCount} high, ${mediumCount} medium, ${exploreCount} explore, ${wildcardCount} wildcard`,
        );

        const byTier = groupByTier(
            seeds.flatMap(
                (seed) => similarCache.get(seed.mbid || seed.name) || [],
            ),
        );
        const everyone = [...byTier.high, ...byTier.medium, ...byTier.explore];

        // One query reads the library membership of all candidates. The picks
        // stay serial, because each one depends on the artists and albums that
        // were seen before.
        const run: PickRun = {
            userId,
            seenAlbums,
            seenArtists,
            membership: await this.prefetchArtistLibraryMembership(everyone),
        };

        logger.debug(`\n   === Selecting from tiers ===`);
        const targets = [
            ["high", highCount],
            ["medium", mediumCount],
            ["explore", exploreCount],
        ] as const;
        for (const [tier, count] of targets) {
            recommendations.push(
                ...(await this.pickAlbums(run, byTier[tier], count, { tier })),
            );
        }

        // Fill up with new artists of any tier, then with new albums of artists
        // that the library has.
        for (const allowOwnedArtists of [false, true]) {
            const missing = similarArtistTarget - recommendations.length;
            if (missing <= 0) break;
            logger.debug(
                `\n   === Filling ${missing} slots (${allowOwnedArtists ? "existing" : "new"} artists) ===`,
            );
            const remaining = everyone.filter(
                ({ name }) => !seenArtists.has(name.toLowerCase()),
            );
            recommendations.push(
                ...(await this.pickAlbums(
                    run,
                    shuffleArray(remaining),
                    missing,
                    { allowOwnedArtists },
                )),
            );
        }

        // Add genre wildcards for variety
        logger.debug(
            `\n   === Adding ${wildcardCount} WILDCARD picks from genre tags ===`,
        );
        const wildcards = await this.tagExplorationStrategy(
            userId,
            wildcardCount,
            seenAlbums,
            seenArtists,
        );
        for (const wc of wildcards) {
            wc.tier = "wildcard";
            recommendations.push(wc);
        }

        // Summary
        const tierCounts = {
            high: recommendations.filter((r) => r.tier === "high").length,
            medium: recommendations.filter((r) => r.tier === "medium").length,
            explore: recommendations.filter((r) => r.tier === "explore").length,
            wildcard: recommendations.filter((r) => r.tier === "wildcard")
                .length,
        };

        logger.debug(`\n[DISCOVERY] Final: ${recommendations.length} albums`);
        logger.debug(
            `   High: ${tierCounts.high}, Medium: ${tierCounts.medium}, Explore: ${tierCounts.explore}, Wildcard: ${tierCounts.wildcard}`,
        );

        return recommendations.slice(0, targetCount);
    }
}
