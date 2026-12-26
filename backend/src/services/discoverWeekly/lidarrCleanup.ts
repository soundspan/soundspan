import { logger } from "../../utils/logger";
import { discoveryBatchLogger } from "../discovery";
import { lidarrService } from "../lidarr";
import { hasLibraryMusic, isDownloadingElsewhere } from "./artistInUse";
import { RecommendationStrategiesService } from "./recommendationStrategies";
import { discoverWeeklyPrisma } from "./state";

/** Owns Lidarr and download cleanup for Discover Weekly batches. */
export class LidarrCleanupService extends RecommendationStrategiesService {
    /**
     * Clear failed transfers at the end of a batch. The queue holds downloads of
     * other people too, so this removes only what a running job of soundspan owns.
     */
    protected async cleanupOrphanedLidarrQueue(batchId: string): Promise<void> {
        const { removed } = await lidarrService.clearFailedQueue();
        logger.debug(
            `[CLEANUP] Removed ${removed} failed transfer(s) after batch ${batchId}`,
        );
    }

    /**
     * Cleanup artists from Lidarr that failed during discovery
     * Only removes artists that:
     * - Have the discovery tag, so discovery added them
     * - Had ALL their downloads fail in this batch
     * - Don't have any other music in the library or from discovery
     *
     * Files are never deleted. Nothing of a failed download was imported, so
     * files of such an artist would belong to somebody.
     */
    protected async cleanupFailedArtists(batchId: string): Promise<void> {
        logger.debug(
            `\n[CLEANUP] Tag-based cleanup for failed discovery artists...`,
        );

        const batch = await discoverWeeklyPrisma.discoveryBatch.findUnique({
            where: { id: batchId },
            include: { jobs: true },
        });

        if (!batch) return;

        // Build sets of artists with and without successful downloads in this batch
        const successfulArtistMbids = new Set<string>();
        const batchArtistMbids = new Set<string>();
        for (const job of batch.jobs) {
            const metadata = job.metadata as any;
            if (!metadata?.artistMbid) continue;
            batchArtistMbids.add(metadata.artistMbid);
            if (job.status === "completed") {
                successfulArtistMbids.add(metadata.artistMbid);
            }
        }

        logger.debug(
            `   ${successfulArtistMbids.size} artists had successful downloads`,
        );

        // Get all artists with the discovery tag
        const discoveryArtists = await lidarrService.getDiscoveryArtists();
        logger.debug(
            `   ${discoveryArtists.length} artists in Lidarr have discovery tag`,
        );

        let removed = 0;
        let kept = 0;

        for (const lidarrArtist of discoveryArtists) {
            const artistMbid = lidarrArtist.foreignArtistId;
            const artistName = lidarrArtist.artistName;

            if (!artistMbid) continue;

            // Keep if artist had successful downloads in this batch
            if (successfulArtistMbids.has(artistMbid)) {
                kept++;
                continue;
            }

            // Keep if artist has liked/moved discovery albums
            const hasKept = await discoverWeeklyPrisma.discoveryAlbum.findFirst(
                {
                    where: {
                        artistMbid,
                        status: { in: ["LIKED", "MOVED"] },
                    },
                },
            );

            if (hasKept) {
                logger.debug(
                    `   Keeping ${artistName} - has liked albums (removing tag)`,
                );
                await lidarrService.removeDiscoveryTagByMbid(artistMbid);
                kept++;
                continue;
            }

            // Another batch can still download albums of the other artists
            if (!batchArtistMbids.has(artistMbid)) {
                kept++;
                continue;
            }

            // Keep if artist has ACTIVE discovery albums, also of another user
            const hasActiveOther =
                await discoverWeeklyPrisma.discoveryAlbum.findFirst({
                    where: { artistMbid, status: "ACTIVE" },
                });

            if (
                hasActiveOther ||
                (await isDownloadingElsewhere(batchId, artistMbid))
            ) {
                logger.debug(
                    `   Keeping ${artistName} - another batch uses it`,
                );
                kept++;
                continue;
            }

            // Artist has discovery tag, no successful downloads, no liked albums = remove
            try {
                // A failed check keeps the artist.
                if (
                    await hasLibraryMusic({
                        mbid: artistMbid,
                        name: artistName,
                    })
                ) {
                    logger.debug(
                        `   Keeping ${artistName} - has library music (removing tag)`,
                    );
                    kept++;
                    await lidarrService.removeDiscoveryTagByMbid(artistMbid);
                    continue;
                }
                const result = await lidarrService.deleteArtistById(
                    lidarrArtist.id,
                );
                if (result.success) {
                    logger.debug(` Removed: ${artistName}`);
                    removed++;
                }
            } catch (error: any) {
                logger.error(
                    ` Failed to remove ${artistName}: ${error.message}`,
                );
            }
        }

        logger.debug(`   Cleanup complete: ${removed} removed, ${kept} kept`);
        await discoveryBatchLogger.info(
            batchId,
            `Lidarr cleanup: ${removed} failed artists removed`,
        );
    }
}
