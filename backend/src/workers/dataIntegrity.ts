/**
 * Data Integrity Worker
 *
 * Periodic cleanup to maintain database health:
 * 1. Remove expired DiscoverExclusion records
 * 2. Clean up orphaned DiscoveryTrack records
 * 3. Return albums that Discover Weekly did not download to the library
 * 4. Move downloaded discovery albums out of the library
 * 5. Consolidate duplicate artists (temp MBID vs real MBID)
 * 6. Clean up orphaned albums and artists (no songs, no albums)
 * 7. Clean up old completed/failed DownloadJob records
 */

import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import type { Prisma } from "@prisma/client";
import { withPrismaRetry } from "../utils/prismaRetry";
import { config } from "../config";
import { cleanupOrphanedLibraryEntities } from "../services/libraryOrphanCleanup";
import {
    DISCOVERY_LIKED_OWNERSHIP_SOURCE,
    promoteAlbumOwnership,
} from "../services/albumOwnershipPromotion";
import { updateArtistCountsInBatches } from "../services/artistCountsService";
import {
    DISCOVERY_FOLDER_TRACK_WHERE,
    DOWNLOADED_DISCOVERY_ALBUM_WHERE,
} from "../services/discovery/discoveryDownloads";
import {
    artistOrphanRetentionGuardWhere,
    providerTrackRetentionCutoff,
} from "../services/providerTrackRetention";
import { ENRICHABLE_TRACK_WHERE } from "../utils/librarySorting";
import {
    addDiscoveryAlbumMarkers,
    addDownloadJobMarkers,
    createDiscoveryMarkers,
    findMislocatedAlbums,
    findReleasableAlbums,
    type AlbumCandidate,
    type DiscoveryMarkers,
} from "./dataIntegrityBatches";

const DATA_INTEGRITY_BATCH_SIZE = 250;
const DATA_INTEGRITY_MAX_PAGES = 1_000;
const DATA_INTEGRITY_MAX_MARKERS = 250_000;
const log = logger.child("DataIntegrity");

interface IntegrityReport {
    expiredExclusions: number;
    orphanedDiscoveryTracks: number;
    releasedAlbums: number;
    mislocatedAlbums: number;
    orphanedAlbums: number;
    consolidatedArtists: number;
    orphanedArtists: number;
    oldDownloadJobs: number;
}

type CursorRow = { id: string };
type BatchLoader<T extends CursorRow> = (cursor?: string) => Promise<T[]>;

async function scanBatches<T extends CursorRow>(
    operationName: string,
    load: BatchLoader<T>,
    consume: (rows: T[]) => Promise<void> | void,
): Promise<void> {
    let cursor: string | undefined;
    for (let page = 0; page < DATA_INTEGRITY_MAX_PAGES; page += 1) {
        const rows = await withPrismaRetry(operationName, () => load(cursor));
        if (rows.length === 0) return;
        await consume(rows);
        if (rows.length < DATA_INTEGRITY_BATCH_SIZE) return;
        cursor = rows[rows.length - 1].id;
    }
    const overflow = await withPrismaRetry(operationName, () => load(cursor));
    if (overflow.length > 0) {
        log.warn(
            `${operationName} truncated at ${DATA_INTEGRITY_MAX_PAGES * DATA_INTEGRITY_BATCH_SIZE} rows`,
        );
    }
}

async function removeExpiredRows(
    report: IntegrityReport,
    now: Date,
): Promise<void> {
    const exclusions = await withPrismaRetry(
        "runDataIntegrityCheck.discoverExclusion.deleteMany",
        () =>
            prisma.discoverExclusion.deleteMany({
                where: { expiresAt: { lt: now } },
            }),
    );
    report.expiredExclusions = exclusions.count;
    const tracks = await withPrismaRetry(
        "runDataIntegrityCheck.discoveryTrack.deleteMany",
        () => prisma.discoveryTrack.deleteMany({ where: { trackId: null } }),
    );
    report.orphanedDiscoveryTracks = tracks.count;
}

async function findDownloadReferences(albums: AlbumCandidate[]) {
    return withPrismaRetry(
        "runDataIntegrityCheck.discoveryAlbum.findMany.activeBatch",
        () =>
            prisma.discoveryAlbum.findMany({
                where: {
                    ...DOWNLOADED_DISCOVERY_ALBUM_WHERE,
                    status: { in: ["ACTIVE", "LIKED", "MOVED"] },
                    OR: [
                        {
                            catalogAlbumId: {
                                in: albums.map((album) => album.id),
                            },
                        },
                        { rgMbid: { in: albums.map((album) => album.rgMbid) } },
                        ...albums.map((album) => ({
                            albumTitle: {
                                equals: album.title,
                                mode: "insensitive" as const,
                            },
                            artistName: {
                                equals: album.artist.name,
                                mode: "insensitive" as const,
                            },
                        })),
                    ],
                },
                select: {
                    catalogAlbumId: true,
                    rgMbid: true,
                    albumTitle: true,
                    artistName: true,
                },
            }),
    );
}

/** Discovery albums with songs on disk, outside the discovery folders. */
const RELEASE_CANDIDATE_WHERE = {
    location: "DISCOVER",
    tracks: {
        some: ENRICHABLE_TRACK_WHERE,
        none: DISCOVERY_FOLDER_TRACK_WHERE,
    },
} satisfies Prisma.AlbumWhereInput;

/** Makes one album a library album, unless something else moved it first. */
async function releaseAlbum(album: AlbumCandidate): Promise<boolean> {
    return withPrismaRetry("runDataIntegrityCheck.releaseAlbum", () =>
        prisma.$transaction(async (transaction) => {
            const claimed = await transaction.album.updateMany({
                where: {
                    ...RELEASE_CANDIDATE_WHERE,
                    id: album.id,
                    artistId: album.artistId,
                    rgMbid: album.rgMbid,
                },
                data: { location: "LIBRARY" },
            });
            if (claimed.count === 0) return false;
            await promoteAlbumOwnership(transaction, album, "native_scan");
            return true;
        }),
    );
}

/**
 * Reads the jobs and downloads after the albums. A download that a scan just
 * imported has its job by then.
 */
async function releaseBatch(albums: AlbumCandidate[]): Promise<number> {
    const jobMarkers = await collectJobMarkers();
    const downloads = await findDownloadReferences(albums);
    const releasable = findReleasableAlbums(albums, downloads, jobMarkers);
    const artistIds = new Set<string>();
    let released = 0;
    for (const album of releasable) {
        if (!(await releaseAlbum(album))) continue;
        released += 1;
        artistIds.add(album.artistId);
    }
    if (released > 0) await updateArtistCountsInBatches([...artistIds]);
    return released;
}

/**
 * Returns DISCOVER albums with songs on disk to the library when Discover
 * Weekly did not download them. This check never deletes songs: the scanner
 * marks a missing file, and the removal purge deletes its row after the grace
 * period.
 */
async function releaseLibraryAlbums(): Promise<number> {
    let released = 0;
    await scanBatches(
        "runDataIntegrityCheck.album.findMany.discoverBatch",
        (cursor) =>
            prisma.album.findMany({
                where: {
                    ...RELEASE_CANDIDATE_WHERE,
                    ...(cursor ? { id: { gt: cursor } } : {}),
                },
                orderBy: { id: "asc" },
                take: DATA_INTEGRITY_BATCH_SIZE,
                select: {
                    id: true,
                    rgMbid: true,
                    title: true,
                    artistId: true,
                    artist: { select: { name: true, mbid: true } },
                },
            }),
        async (albums) => {
            released += await releaseBatch(albums);
        },
    );
    if (released > 0) log.info("Returned albums to the library", { released });
    return released;
}

async function collectJobMarkers(): Promise<DiscoveryMarkers> {
    const markers = createDiscoveryMarkers(DATA_INTEGRITY_MAX_MARKERS);
    await scanBatches(
        "runDataIntegrityCheck.downloadJob.findMany.discoveryBatch",
        (cursor) =>
            prisma.downloadJob.findMany({
                where: {
                    discoveryBatchId: { not: null },
                    status: { in: ["pending", "processing", "completed"] },
                    ...(cursor ? { id: { gt: cursor } } : {}),
                },
                orderBy: { id: "asc" },
                take: DATA_INTEGRITY_BATCH_SIZE,
                select: { id: true, targetMbid: true, metadata: true },
            }),
        (jobs) => addDownloadJobMarkers(markers, jobs),
    );
    return markers;
}

async function addDownloadedAlbumMarkers(
    markers: DiscoveryMarkers,
): Promise<void> {
    await scanBatches(
        "runDataIntegrityCheck.discoveryAlbum.findMany.markerBatch",
        (cursor) =>
            prisma.discoveryAlbum.findMany({
                where: {
                    ...DOWNLOADED_DISCOVERY_ALBUM_WHERE,
                    ...(cursor ? { id: { gt: cursor } } : {}),
                },
                orderBy: { id: "asc" },
                take: DATA_INTEGRITY_BATCH_SIZE,
                select: {
                    id: true,
                    artistName: true,
                    artistMbid: true,
                },
            }),
        (albums) => addDiscoveryAlbumMarkers(markers, albums),
    );
}

async function findProtectedArtistIds(albums: AlbumCandidate[]) {
    const rows = await withPrismaRetry(
        "runDataIntegrityCheck.ownedAlbum.findMany.protectedBatch",
        () =>
            prisma.ownedAlbum.findMany({
                where: {
                    artistId: { in: albums.map((album) => album.artistId) },
                    source: {
                        in: ["native_scan", DISCOVERY_LIKED_OWNERSHIP_SOURCE],
                    },
                },
                select: { artistId: true },
                distinct: ["artistId"],
            }),
    );
    return new Set(rows.map((row) => row.artistId));
}

async function findLikedArtistMbids(albums: AlbumCandidate[]) {
    const mbids = albums.flatMap((album) =>
        album.artist.mbid ? [album.artist.mbid] : [],
    );
    if (mbids.length === 0) return new Set<string>();
    const rows = await withPrismaRetry(
        "runDataIntegrityCheck.discoveryAlbum.findMany.likedBatch",
        () =>
            prisma.discoveryAlbum.findMany({
                where: {
                    artistMbid: { in: mbids },
                    status: { in: ["LIKED", "MOVED"] },
                },
                select: { artistMbid: true },
                distinct: ["artistMbid"],
            }),
    );
    return new Set(
        rows.flatMap((row) => (row.artistMbid ? [row.artistMbid] : [])),
    );
}

async function relocateLibraryBatch(
    albums: AlbumCandidate[],
    markers: DiscoveryMarkers,
): Promise<number> {
    const [protectedArtists, likedMbids] = await Promise.all([
        findProtectedArtistIds(albums),
        findLikedArtistMbids(albums),
    ]);
    const mislocated = findMislocatedAlbums(
        albums,
        markers,
        protectedArtists,
        likedMbids,
    );
    if (mislocated.length === 0) return 0;
    const ids = mislocated.map((album) => album.id);
    const rgMbids = mislocated.map((album) => album.rgMbid);
    const updated = await withPrismaRetry(
        "runDataIntegrityCheck.album.updateMany.mislocatedBatch",
        () =>
            prisma.album.updateMany({
                where: { id: { in: ids }, location: "LIBRARY" },
                data: { location: "DISCOVER" },
            }),
    );
    await withPrismaRetry(
        "runDataIntegrityCheck.ownedAlbum.deleteMany.mislocatedBatch",
        () =>
            prisma.ownedAlbum.deleteMany({
                where: {
                    rgMbid: { in: rgMbids },
                    source: { not: "native_scan" },
                },
            }),
    );
    return updated.count;
}

async function fixMislocatedAlbums(markers: DiscoveryMarkers): Promise<number> {
    let fixed = 0;
    await scanBatches(
        "runDataIntegrityCheck.album.findMany.libraryBatch",
        (cursor) =>
            prisma.album.findMany({
                where: {
                    location: "LIBRARY",
                    ...(cursor ? { id: { gt: cursor } } : {}),
                },
                orderBy: { id: "asc" },
                take: DATA_INTEGRITY_BATCH_SIZE,
                select: {
                    id: true,
                    rgMbid: true,
                    title: true,
                    artistId: true,
                    artist: { select: { name: true, mbid: true } },
                },
            }),
        async (albums) => {
            fixed += await relocateLibraryBatch(albums, markers);
        },
    );
    return fixed;
}

async function consolidateArtistBatch(
    artists: Array<{ id: string; normalizedName: string }>,
): Promise<number> {
    const realArtists = await withPrismaRetry(
        "runDataIntegrityCheck.artist.findMany.realBatch",
        () =>
            prisma.artist.findMany({
                where: {
                    normalizedName: {
                        in: artists.map((row) => row.normalizedName),
                    },
                    mbid: { not: { startsWith: "temp-" } },
                },
                orderBy: { id: "asc" },
                select: { id: true, normalizedName: true },
            }),
    );
    const realByName = new Map<string, string>();
    for (const artist of realArtists) {
        if (!realByName.has(artist.normalizedName)) {
            realByName.set(artist.normalizedName, artist.id);
        }
    }
    let consolidated = 0;
    for (const artist of artists) {
        const realId = realByName.get(artist.normalizedName);
        if (!realId) continue;
        await withPrismaRetry(
            "runDataIntegrityCheck.album.updateMany.consolidateArtist",
            () =>
                prisma.album.updateMany({
                    where: { artistId: artist.id },
                    data: { artistId: realId },
                }),
        );
        consolidated += 1;
    }
    return consolidated;
}

async function consolidateTempArtists(
    artistRetentionWhere: Prisma.ArtistWhereInput,
): Promise<number> {
    let consolidated = 0;
    await scanBatches(
        "runDataIntegrityCheck.artist.findMany.tempBatch",
        (cursor) =>
            prisma.artist.findMany({
                where: {
                    mbid: { startsWith: "temp-" },
                    ...artistRetentionWhere,
                    ...(cursor ? { id: { gt: cursor } } : {}),
                },
                orderBy: { id: "asc" },
                take: DATA_INTEGRITY_BATCH_SIZE,
                select: { id: true, normalizedName: true },
            }),
        async (artists) => {
            consolidated += await consolidateArtistBatch(artists);
        },
    );
    return consolidated;
}

async function removeOldDownloadJobs(now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1_000);
    const result = await withPrismaRetry(
        "runDataIntegrityCheck.downloadJob.deleteMany.oldJobs",
        () =>
            prisma.downloadJob.deleteMany({
                where: {
                    status: { in: ["completed", "failed"] },
                    completedAt: { lt: cutoff },
                },
            }),
    );
    return result.count;
}

function logReport(report: IntegrityReport): void {
    log.debug("Data integrity check complete", report);
}

/** Runs bounded, cursor-paginated database integrity maintenance. */
export async function runDataIntegrityCheck(): Promise<IntegrityReport> {
    log.debug("Running data integrity check");
    const now = new Date();
    const cutoff = providerTrackRetentionCutoff(
        now,
        config.workers.providerTrackRetentionDays,
    );
    const artistRetentionWhere = artistOrphanRetentionGuardWhere(cutoff);

    const report: IntegrityReport = {
        expiredExclusions: 0,
        orphanedDiscoveryTracks: 0,
        releasedAlbums: 0,
        mislocatedAlbums: 0,
        orphanedAlbums: 0,
        consolidatedArtists: 0,
        orphanedArtists: 0,
        oldDownloadJobs: 0,
    };

    await removeExpiredRows(report, now);
    report.releasedAlbums = await releaseLibraryAlbums();
    const markers = await collectJobMarkers();
    await addDownloadedAlbumMarkers(markers);
    report.mislocatedAlbums = await fixMislocatedAlbums(markers);
    report.consolidatedArtists =
        await consolidateTempArtists(artistRetentionWhere);
    const orphanedParents = await cleanupOrphanedLibraryEntities(now);
    report.orphanedAlbums = orphanedParents.albumsDeleted;
    report.orphanedArtists = orphanedParents.artistsDeleted;
    report.oldDownloadJobs = await removeOldDownloadJobs(now);
    logReport(report);
    return report;
}
