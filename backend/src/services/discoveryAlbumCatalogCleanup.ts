import { Prisma, type DiscoverStatus } from "@prisma/client";
import { config } from "../config";
import { prisma } from "../utils/db";
import { updateArtistCounts } from "./artistCountsService";
import { promoteAlbumOwnership } from "./albumOwnershipPromotion";
import {
    DiscoveryCatalogResolutionError,
    type DiscoveryCatalogIdentity,
    type LockedDiscoveryCatalogRow,
    resolveDiscoveryCatalogAlbum,
    retryDiscoveryLinkDrift,
} from "./discoveryCatalogAlbum";
import {
    discoveryAlbumOrphanRetentionGuardWhere,
    findUnlinkedLikedDiscoveryRgMbids,
    providerTrackRetentionCutoff,
} from "./providerTrackRetention";

/**
 * Outcome of a guarded discovery catalog deletion attempt. "released" means
 * that only the listener's own claim is gone and the album stays.
 */
export type DiscoveryAlbumCatalogDeleteResult =
    "deleted" | "retained" | "absent" | "released";

const CLEANUP_ELIGIBLE_STATUSES: readonly DiscoverStatus[] = [
    "ACTIVE",
    "DELETED",
];

class DiscoveryCatalogRetainedError extends Error {}

function requireEligibleStatuses(
    rows: readonly { status: DiscoverStatus }[],
): void {
    const allEligible = rows.every((row) =>
        CLEANUP_ELIGIBLE_STATUSES.includes(row.status),
    );
    if (!allEligible) {
        throw new DiscoveryCatalogRetainedError(
            "A linked discovery row is no longer cleanup eligible",
        );
    }
}

async function claimDiscoveryRows(
    transaction: Prisma.TransactionClient,
    discoveryAlbumIds: readonly string[],
): Promise<void> {
    const claim = await transaction.discoveryAlbum.updateMany({
        where: {
            id: { in: [...discoveryAlbumIds] },
            status: { in: [...CLEANUP_ELIGIBLE_STATUSES] },
        },
        data: { status: "DELETED" },
    });
    if (claim.count !== discoveryAlbumIds.length) {
        throw new DiscoveryCatalogRetainedError(
            "The cleanup claim changed after discovery rows were locked",
        );
    }
}

/**
 * Whether another listener still plays the album. Rows with another or no
 * catalog link count through their release group and their Lidarr album.
 */
async function hasOtherListener(
    transaction: Prisma.TransactionClient,
    { rgMbid, lidarrAlbumId }: DiscoveryCatalogIdentity,
    rows: readonly LockedDiscoveryCatalogRow[],
    userId: string,
): Promise<boolean> {
    if (rows.some((row) => row.userId !== userId && row.status === "ACTIVE"))
        return true;
    const other = await transaction.discoveryAlbum.findFirst({
        where: {
            userId: { not: userId },
            status: "ACTIVE",
            OR: [{ rgMbid }, ...(lidarrAlbumId ? [{ lidarrAlbumId }] : [])],
        },
        select: { id: true },
    });
    return other !== null;
}

async function deleteDiscoveryTracks(
    transaction: Prisma.TransactionClient,
    discoveryAlbumIds: readonly string[],
): Promise<void> {
    await transaction.discoveryTrack.deleteMany({
        where: { discoveryAlbumId: { in: [...discoveryAlbumIds] } },
    });
}

interface CatalogDeleteOptions {
    /** The files belong to somebody, so the album stays. */
    keepAlbum?: boolean;
    /**
     * Files must be deleted after the commit. The row stays ACTIVE until the
     * caller has done that, so an interrupted cleanup is found again.
     */
    filesPending?: boolean;
}

/**
 * Claims the linked eligible discovery rows and deletes the catalog album. A
 * retry may reclaim DELETED; any linked LIKED or MOVED row retains content.
 * While another listener has the album, only the rows of this listener are
 * claimed. `keepAlbum` does the same and makes the album a library album,
 * because its files belong to somebody.
 */
export async function deleteDiscoveryAlbumCatalogEntry(
    discoveryIdentity: DiscoveryCatalogIdentity,
    now: Date = new Date(),
    { keepAlbum = false, filesPending = false }: CatalogDeleteOptions = {},
): Promise<DiscoveryAlbumCatalogDeleteResult> {
    const cutoff = providerTrackRetentionCutoff(
        now,
        config.workers.providerTrackRetentionDays,
    );
    let promotedArtistId: string | undefined;
    try {
        const result = await retryDiscoveryLinkDrift(() =>
            prisma.$transaction<DiscoveryAlbumCatalogDeleteResult>(
                async (transaction) => {
                    const resolution = await resolveDiscoveryCatalogAlbum(
                        transaction,
                        discoveryIdentity,
                        {
                            expectedStatuses: CLEANUP_ELIGIBLE_STATUSES,
                            lockAllLinkedRows: true,
                        },
                    );
                    if (!resolution) throw new DiscoveryCatalogRetainedError();

                    const rows = resolution.discoveryRows;
                    requireEligibleStatuses(rows);
                    const { userId } = rows.find(
                        (row) => row.id === discoveryIdentity.id,
                    )!;
                    if (
                        keepAlbum ||
                        (await hasOtherListener(
                            transaction,
                            discoveryIdentity,
                            rows,
                            userId,
                        ))
                    ) {
                        const ownIds = rows
                            .filter((row) => row.userId === userId)
                            .map((row) => row.id);
                        await claimDiscoveryRows(transaction, ownIds);
                        await deleteDiscoveryTracks(transaction, ownIds);
                        if (
                            keepAlbum &&
                            resolution.catalogAlbum?.location === "DISCOVER"
                        ) {
                            await promoteAlbumOwnership(
                                transaction,
                                resolution.catalogAlbum,
                                "native_scan",
                            );
                            promotedArtistId = resolution.catalogAlbum.artistId;
                        }
                        return "released";
                    }
                    const linkedIds = rows.map((row) => row.id);
                    await claimDiscoveryRows(transaction, linkedIds);
                    if (filesPending) {
                        await transaction.discoveryAlbum.update({
                            where: { id: discoveryIdentity.id },
                            data: { status: "ACTIVE" },
                        });
                    }
                    if (!resolution.catalogAlbum) return "absent";

                    const unlinkedLikedRgMbids =
                        await findUnlinkedLikedDiscoveryRgMbids(transaction);
                    const retentionWhere =
                        discoveryAlbumOrphanRetentionGuardWhere(
                            cutoff,
                            unlinkedLikedRgMbids,
                        );
                    const deleted = await transaction.album.deleteMany({
                        where: {
                            id: resolution.catalogAlbum.id,
                            ...retentionWhere,
                        },
                    });
                    if (deleted.count !== 1) {
                        throw new DiscoveryCatalogRetainedError(
                            "The catalog album is retained",
                        );
                    }
                    await deleteDiscoveryTracks(transaction, linkedIds);
                    return "deleted";
                },
            ),
        );
        if (promotedArtistId) await updateArtistCounts(promotedArtistId);
        return result;
    } catch (error: unknown) {
        if (
            error instanceof DiscoveryCatalogRetainedError ||
            error instanceof DiscoveryCatalogResolutionError
        ) {
            return "retained";
        }
        throw error;
    }
}
