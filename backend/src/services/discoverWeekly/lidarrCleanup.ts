import axios from "axios";
import { logger } from "../../utils/logger";
import { asPlainObject } from "../../utils/plainObject";
import { getSystemSettings } from "../../utils/systemSettings";
import { discoveryBatchLogger } from "../discovery";
import { lidarrService } from "../lidarr";
import { hasLibraryMusic, isDownloadingElsewhere } from "./artistInUse";
import { RecommendationStrategiesService } from "./recommendationStrategies";
import { discoverWeeklyPrisma } from "./state";

/** Owns Lidarr and download cleanup for Discover Weekly batches. */
export class LidarrCleanupService extends RecommendationStrategiesService {
    /**
     * Cleanup orphaned Lidarr queue items that belong to this discovery batch
     * but are no longer needed (download completed but album not in final playlist)
     */
    protected async cleanupOrphanedLidarrQueue(batchId: string): Promise<void> {
        logger.debug(`\n[CLEANUP] Checking for orphaned Lidarr queue items...`);

        try {
            const batch = await discoverWeeklyPrisma.discoveryBatch.findUnique({
                where: { id: batchId },
                include: { jobs: true },
            });

            if (!batch) return;

            const settings = await getSystemSettings();
            if (
                !settings?.lidarrEnabled ||
                !settings?.lidarrUrl ||
                !settings?.lidarrApiKey
            ) {
                return;
            }

            // `lidarrRef` can also hold a download that was matched by title.
            const ourDownloadIds = new Set<string>();
            for (const job of batch.jobs) {
                const { ownDownloadId } = asPlainObject(job.metadata);
                if (
                    job.status !== "completed" &&
                    typeof ownDownloadId === "string"
                )
                    ourDownloadIds.add(ownDownloadId);
            }

            if (ourDownloadIds.size === 0) {
                logger.debug(`   No download IDs to check`);
                return;
            }

            // Get Lidarr queue
            const queueResponse = await axios.get(
                `${settings.lidarrUrl}/api/v1/queue`,
                {
                    params: { pageSize: 500 },
                    headers: { "X-Api-Key": settings.lidarrApiKey },
                    timeout: 30000,
                },
            );

            const queueItems = queueResponse.data?.records || [];
            let removed = 0;

            for (const item of queueItems) {
                const downloadId = item.downloadId;

                // Check if this is one of our downloads
                if (downloadId && ourDownloadIds.has(downloadId)) {
                    // Check if it's in a stuck state
                    const isStuck =
                        item.status === "warning" ||
                        item.status === "failed" ||
                        item.trackedDownloadState === "importFailed" ||
                        item.trackedDownloadState === "importBlocked";

                    if (isStuck) {
                        try {
                            await axios.delete(
                                `${settings.lidarrUrl}/api/v1/queue/${item.id}`,
                                {
                                    params: {
                                        removeFromClient: true,
                                        blocklist: true,
                                    },
                                    headers: {
                                        "X-Api-Key": settings.lidarrApiKey,
                                    },
                                    timeout: 10000,
                                },
                            );
                            logger.debug(
                                `   Removed orphaned queue item: ${item.title}`,
                            );
                            removed++;
                        } catch (e) {
                            // Ignore removal errors
                        }
                    }
                }
            }

            if (removed > 0) {
                logger.debug(`   Cleaned up ${removed} orphaned queue item(s)`);
            } else {
                logger.debug(`   No orphaned queue items found`);
            }
        } catch (error: any) {
            logger.error(
                `[CLEANUP] Error cleaning orphaned queue:`,
                error.message,
            );
        }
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
