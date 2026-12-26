import * as fs from "fs";
import type { Prisma } from "@prisma/client";
import { logger } from "../utils/logger";
import { exactBytes } from "../utils/recordingBytes";
import * as path from "path";
import { confirmScanSource, readScanRecording } from "./scanRecording";
import { safeResolvePath } from "../utils/safeResolvePath";
import { prisma } from "../utils/db";
import PQueue from "p-queue";
import { CoverArtExtractor } from "./coverArtExtractor";
import {
    type AlbumCoverInput,
    resolveAlbumCover,
} from "./metadata/albumCoverResolver";
import {
    normalizeArtistName,
    normalizeForExactKey,
    extractPrimaryArtist,
} from "../utils/artistNormalization";
import { processBatched } from "../utils/async";
import { computeAudioStreamHash } from "./audioHash";
import { matchTrackIdentities } from "./trackIdentityMatcher";
import { cleanupOrphanedLibraryEntities } from "./libraryOrphanCleanup";
import { config } from "../config";
import { trackMappingService } from "./trackMappingService";
import {
    federationDedupConfidence,
    type FederationDedupIdentity,
} from "../utils/federationDedup";
import { rebindMovedTrack } from "./trackRebinding";
import { recomputeAlbumLoudness } from "./albumLoudness";
import { persistScannedTrack } from "./scannedTrackPersistence";
import { promoteAlbumOwnership } from "./albumOwnershipPromotion";
import { updateArtistCountsInBatches } from "./artistCountsService";
import {
    resolveScannerAlbum,
    resolveScannerArtist,
} from "./musicScannerIdentity";
import { bumpSearchCacheVersion } from "./searchCacheVersion";
import { deduplicateScannerAlbums } from "./scannerAlbumDedup";
import { isInHiddenFolder, lookUpLibraryFile } from "./libraryFile";
import { keepMissingFiles } from "./missingLibraryFiles";
import { parseScanPaths } from "./libraryFileScan";

const scanLogger = logger.child("MusicScannerService");
const TRACK_IDENTITY_SELECT = {
    id: true,
    filePath: true,
    fileModified: true,
    fileSize: true,
    duration: true,
    title: true,
    discNo: true,
    trackNo: true,
    mime: true,
    albumId: true,
    audioHash: true,
    audioHashedAt: true,
    recordingMbid: true,
    isrc: true,
    removedAt: true,
    album: { select: { rgMbid: true, artistId: true } },
} satisfies Prisma.TrackSelect;

const FEDERATION_RECONCILIATION_TRACK_SELECT = {
    ...TRACK_IDENTITY_SELECT,
    album: { select: { rgMbid: true, location: true, artistId: true } },
} satisfies Prisma.TrackSelect;

type IdentityTrackRow = Prisma.TrackGetPayload<{
    select: typeof TRACK_IDENTITY_SELECT;
}>;

type FederationLocalIdentityTrackRow = Prisma.TrackGetPayload<{
    select: typeof FEDERATION_RECONCILIATION_TRACK_SELECT;
}>;

type LocalIdentityTrackRow = Omit<IdentityTrackRow, "filePath"> & {
    filePath: string;
};

function keepTracksWithPaths(
    tracks: readonly IdentityTrackRow[],
): LocalIdentityTrackRow[] {
    return tracks.flatMap((track) =>
        track.filePath === null ? [] : [{ ...track, filePath: track.filePath }],
    );
}

function isTrackRemoved(
    track: Pick<LocalIdentityTrackRow, "removedAt">,
): boolean {
    return track.removedAt instanceof Date;
}

type LibraryHealthRecordDelegate = {
    upsert(args: Prisma.LibraryHealthRecordUpsertArgs): Promise<unknown>;
    deleteMany(
        args: Prisma.LibraryHealthRecordDeleteManyArgs,
    ): Promise<unknown>;
};

function getLibraryHealthRecordDelegate(): LibraryHealthRecordDelegate {
    return (
        prisma as typeof prisma & {
            libraryHealthRecord: LibraryHealthRecordDelegate;
        }
    ).libraryHealthRecord;
}

function isPrismaRecordNotFound(error: unknown): boolean {
    return Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2025",
    );
}

function toErrorMessage(error: unknown): string {
    const message =
        error && typeof error === "object" && "message" in error
            ? error.message
            : error;
    return String(message ?? error);
}

function mergeTracksById(
    first: readonly LocalIdentityTrackRow[],
    second: readonly LocalIdentityTrackRow[],
): LocalIdentityTrackRow[] {
    const tracksById = new Map(first.map((track) => [track.id, track]));
    for (const track of second) tracksById.set(track.id, track);
    return [...tracksById.values()];
}

const AUDIO_EXTENSIONS = new Set([
    ".mp3",
    ".flac",
    ".m4a",
    ".aac",
    ".ogg",
    ".opus",
    ".wav",
    ".wma",
    ".ape",
    ".wv",
]);
const MAX_SCAN_DEPTH = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
const TRACK_PATH_QUERY_BATCH_SIZE = 10_000;
const REMOVED_TRACK_REVIVAL_POOL_LIMIT = 10_000;
// Cap health writes at the worker database pool's four connections.
const HEALTH_WRITE_BATCH_SIZE = 4;
const MAX_FEDERATED_DEDUP_CANDIDATES = 10_000;
const MAX_FEDERATED_DEDUP_TIERS = 4;
const MAX_FEDERATED_DEDUP_TOTAL_CANDIDATES =
    MAX_FEDERATED_DEDUP_TIERS * MAX_FEDERATED_DEDUP_CANDIDATES;
const DISCOVERY_DOWNLOAD_SELECT = {
    id: true,
    metadata: true,
} satisfies Prisma.DownloadJobSelect;
type DiscoveryDownloadIdentity = Prisma.DownloadJobGetPayload<{
    select: typeof DISCOVERY_DOWNLOAD_SELECT;
}>;
type AlbumResolution = Awaited<ReturnType<typeof resolveScannerAlbum>>;

type ScanRecording = Awaited<ReturnType<typeof readScanRecording>>;
type ScanArtist = Awaited<ReturnType<typeof resolveRecordingArtist>>;

async function resolveRecordingArtist(input: ScanRecording["artist"]) {
    const { artist, artistName, matchKind } = await resolveScannerArtist(input);
    // Only an exact match may adopt better capitalization from tags.
    const current = artist.name[0];
    const next = artistName[0];
    if (
        matchKind === "exact" &&
        artist.name !== artistName &&
        current &&
        next &&
        current === current.toLowerCase() &&
        next === next.toUpperCase()
    ) {
        await prisma.artist.update({
            where: { id: artist.id },
            data: { name: artistName },
        });
    }
    return { artistId: artist.id, artistName };
}

async function scanHash(
    absolutePath: string,
    computeHash: boolean,
    existing: string | null,
) {
    const computed = computeHash
        ? await computeAudioStreamHash(absolutePath)
        : undefined;
    // A failed read must not erase the last known audio identity.
    if (computed === undefined || (computed === null && existing !== null))
        return { computed, fields: {} };
    return {
        computed,
        fields: {
            audioHash: computed,
            audioHashedAt: computed ? new Date() : null,
        },
    };
}

function needsCover(root: string, coverUrl: string | null): boolean {
    if (!coverUrl) return true;
    if (!coverUrl.startsWith("native:")) return false;
    const file = safeResolvePath(root, coverUrl.slice("native:".length));
    return !file || !fs.existsSync(file);
}

async function saveProviderCover(
    albumId: string,
    input: AlbumCoverInput,
): Promise<void> {
    try {
        const cover = await resolveAlbumCover(input);
        if (cover)
            await prisma.album.update({
                where: { id: albumId },
                data: { coverUrl: cover.url },
            });
    } catch {
        scanLogger.warn("Album cover lookup failed during scan");
    }
}

interface ScanBatch {
    musicPath: string;
    result: ScanResult;
    progress: ScanProgress;
    tracksByPath: ReadonlyMap<string, LocalIdentityTrackRow>;
    needsDiscBackfill: boolean;
    /** The caller knows that these files belong to the library. */
    intoLibrary: boolean;
    newTrackPaths: Set<string>;
    albumPromotions: Map<string, Promise<void>>;
    failedPaths: Set<string>;
}

interface RecordingPlan {
    observed?: fs.Stats;
    existing?: LocalIdentityTrackRow;
    changed: boolean;
    intoLibrary?: boolean;
    albumPromotions: Map<string, Promise<void>>;
}

function createScanBatch(
    musicPath: string,
    filesTotal: number,
    tracksByPath: ScanBatch["tracksByPath"],
    needsDiscBackfill: boolean,
): ScanBatch {
    const result: ScanResult = {
        tracksAdded: 0,
        tracksUpdated: 0,
        tracksRemoved: 0,
        errors: [],
        duration: 0,
    };

    return {
        musicPath,
        result,
        needsDiscBackfill,
        intoLibrary: false,
        tracksByPath,
        progress: {
            filesScanned: 0,
            filesTotal,
            currentFile: "",
            errors: [],
        },
        newTrackPaths: new Set(),
        failedPaths: new Set(),
        albumPromotions: new Map(),
    };
}

function recordingChanged(
    track: LocalIdentityTrackRow,
    stats: fs.Stats,
): boolean {
    return (
        isTrackRemoved(track) ||
        !track.fileModified ||
        track.fileModified < stats.mtime ||
        track.fileSize !== exactBytes(stats.size)
    );
}

function recordFileError(batch: ScanBatch, file: string, cause: unknown): void {
    if (batch.failedPaths.has(file)) return;
    batch.failedPaths.add(file);
    const error = { file, error: toErrorMessage(cause) };
    batch.result.errors.push(error);
    batch.progress.errors.push(error);
    scanLogger.error("Recording scan failed", {
        failedFiles: batch.failedPaths.size,
    });
}

/** Resolve a scan job's file list. One bad entry rejects the whole list. */
function resolveKnownFiles(
    musicPath: string,
    relativePaths: readonly string[],
): string[] {
    const files = parseScanPaths(relativePaths).map((relativePath) => {
        const file = safeResolvePath(musicPath, relativePath);
        const extension = path.extname(relativePath).toLowerCase();
        if (
            !file ||
            !AUDIO_EXTENSIONS.has(extension) ||
            isInHiddenFolder(path.relative(musicPath, file))
        )
            throw new RangeError(
                "Scan path is not an audio file in the library",
            );
        return file;
    });
    return [...new Set(files)];
}

interface ScanProgress {
    filesScanned: number;
    filesTotal: number;
    currentFile: string;
    errors: Array<{ file: string; error: string }>;
}

interface ScanResult {
    tracksAdded: number;
    tracksUpdated: number;
    tracksRemoved: number;
    errors: Array<{ file: string; error: string }>;
    duration: number;
}

/** Scans local audio metadata into the library. */
export class MusicScannerService {
    private scanQueue = new PQueue({ concurrency: config.scanFileConcurrency });
    private progressCallback?: (progress: ScanProgress) => void;
    private readonly coverArtExtractor?: {
        root: string;
        extractor: CoverArtExtractor;
    };
    private touchedArtistIds = new Set<string>();
    private albumResolutions = new Map<string, Promise<AlbumResolution>>();
    private discoveryDownloadIdentities?: Promise<DiscoveryDownloadIdentity[]>;

    constructor(
        progressCallback?: (progress: ScanProgress) => void,
        coverCachePath?: string,
    ) {
        this.progressCallback = progressCallback;
        if (coverCachePath) {
            this.coverArtExtractor = {
                root: coverCachePath,
                extractor: new CoverArtExtractor(coverCachePath),
            };
        }
    }

    private async promoteNativeAlbum(album: {
        id: string;
        artistId: string;
        rgMbid: string;
        location: string;
    }): Promise<void> {
        if (album.location === "LIBRARY") {
            const ownership = await prisma.ownedAlbum.findUnique({
                where: {
                    artistId_rgMbid: {
                        artistId: album.artistId,
                        rgMbid: album.rgMbid,
                    },
                },
                select: { source: true },
            });
            if (ownership?.source === "native_scan") return;
        }
        await prisma.$transaction((transaction) =>
            promoteAlbumOwnership(transaction, album, "native_scan"),
        );
    }

    private promoteNativeAlbumOnce(
        album: {
            id: string;
            artistId: string;
            rgMbid: string;
            location: string;
        },
        albumPromotions: Map<string, Promise<void>>,
    ): Promise<void> {
        const currentPromotion = albumPromotions.get(album.id);
        if (currentPromotion) return currentPromotion;
        let promotion: Promise<void>;
        promotion = this.promoteNativeAlbum(album).catch((error: unknown) => {
            if (albumPromotions.get(album.id) === promotion) {
                albumPromotions.delete(album.id);
            }
            throw error;
        });
        albumPromotions.set(album.id, promotion);
        return promotion;
    }

    private resolveOnce<T>(
        resolutions: Map<string, Promise<T>>,
        key: string,
        resolve: () => Promise<T>,
    ): Promise<T> {
        const existing = resolutions.get(key);
        if (existing) return existing;
        let resolution: Promise<T>;
        resolution = resolve().finally(() => {
            if (resolutions.get(key) === resolution) resolutions.delete(key);
        });
        resolutions.set(key, resolution);
        return resolution;
    }

    private async markTrackHealthIssue(
        trackId: string,
        status: "MISSING_FROM_DISK" | "UNREADABLE_METADATA",
        filePath: string,
        detail?: string,
    ): Promise<void> {
        await getLibraryHealthRecordDelegate().upsert({
            where: { trackId },
            update: {
                status,
                filePath,
                detail: detail ?? null,
            },
            create: {
                trackId,
                status,
                filePath,
                detail: detail ?? null,
            },
        });
    }

    private async clearTrackHealthIssue(trackId: string): Promise<void> {
        await getLibraryHealthRecordDelegate().deleteMany({
            where: { trackId },
        });
    }

    private async markMissingTracks(
        tracks: Array<{ id: string; filePath: string }>,
    ): Promise<void> {
        await processBatched(tracks, HEALTH_WRITE_BATCH_SIZE, (batch) =>
            Promise.all(
                batch.map((track) =>
                    this.markTrackHealthIssue(
                        track.id,
                        "MISSING_FROM_DISK",
                        track.filePath,
                    ),
                ),
            ),
        );
        logger.debug(
            `Recorded ${tracks.length} missing tracks in library health`,
        );
    }

    private async handleMissingTracks(
        tracks: Array<{ id: string; filePath: string; albumId: string }>,
        audioFileCount: number,
    ): Promise<number> {
        if (audioFileCount === 0) {
            await this.markMissingTracks(tracks);
            logger.warn(
                "Skipped removing missing tracks because no audio files were found; the music directory may be unavailable",
            );
            return 0;
        }

        await this.markMissingTracks(tracks);
        const removed = await prisma.$transaction(async (transaction) => {
            const result = await transaction.track.updateMany({
                where: {
                    id: { in: tracks.map((track) => track.id) },
                    origin: "LOCAL",
                    removedAt: null,
                },
                data: { removedAt: new Date() },
            });
            if (result.count > 0) {
                await recomputeAlbumLoudness(
                    transaction,
                    tracks.map((track) => track.albumId),
                );
            }
            return result;
        });
        logger.info(
            `Soft-removed ${removed.count} missing tracks from the library`,
        );
        return removed.count;
    }

    private async rebindMovedTracks(
        missing: LocalIdentityTrackRow[],
        candidatePaths: readonly string[],
        revival = false,
    ): Promise<{
        unmatched: LocalIdentityTrackRow[];
        rebound: number;
        consumedCandidatePaths: string[];
    }> {
        if (missing.length === 0 || candidatePaths.length === 0) {
            return {
                unmatched: missing,
                rebound: 0,
                consumedCandidatePaths: [],
            };
        }
        const candidates = await this.loadTracksByPaths(candidatePaths);
        const matches = matchTrackIdentities(missing, candidates);
        const reboundMatches: typeof matches = [];
        for (const match of matches) {
            try {
                await rebindMovedTrack(match, revival);
                reboundMatches.push(match);
                this.touchedArtistIds.add(match.missing.album.artistId);
                this.touchedArtistIds.add(match.candidate.album.artistId);
            } catch (error: unknown) {
                if (!isPrismaRecordNotFound(error)) throw error;
                scanLogger.warn(
                    `Skipped re-binding ${match.missing.id}; a matched track changed concurrently`,
                );
            }
        }
        const reboundIds = new Set(
            reboundMatches.map((match) => match.missing.id),
        );
        return {
            unmatched: missing.filter((track) => !reboundIds.has(track.id)),
            rebound: reboundMatches.length,
            consumedCandidatePaths: reboundMatches.map(
                (match) => match.candidate.filePath,
            ),
        };
    }

    private async loadTracksByPaths(
        filePaths: readonly string[],
    ): Promise<LocalIdentityTrackRow[]> {
        const tracks = await processBatched(
            [...filePaths],
            TRACK_PATH_QUERY_BATCH_SIZE,
            (batch) =>
                prisma.track.findMany({
                    where: {
                        origin: "LOCAL",
                        filePath: { in: batch },
                    },
                    select: TRACK_IDENTITY_SELECT,
                }),
        );
        return keepTracksWithPaths(tracks);
    }

    private async loadTracksForScan(
        scannedPaths: ReadonlySet<string>,
    ): Promise<LocalIdentityTrackRow[]> {
        const activeRows = await prisma.track.findMany({
            where: {
                origin: "LOCAL",
                filePath: { not: null },
                removedAt: null,
            },
            select: TRACK_IDENTITY_SELECT,
        });
        const activeTracks = keepTracksWithPaths(activeRows);
        const tracksAtScannedPaths = await this.loadTracksByPaths([
            ...scannedPaths,
        ]);
        return mergeTracksById(activeTracks, tracksAtScannedPaths);
    }

    private async reviveRemovedTracks(
        candidatePaths: readonly string[],
    ): Promise<number> {
        if (candidatePaths.length === 0) return 0;
        const retentionDays = config.workers.trackRemovalRetentionDays;
        if (retentionDays === 0) return 0;
        const purgeCutoff = new Date(Date.now() - retentionDays * DAY_MS);
        const removedRows = await prisma.track.findMany({
            where: {
                origin: "LOCAL",
                filePath: { not: null },
                removedAt: { not: null, gte: purgeCutoff },
            },
            orderBy: { removedAt: "desc" },
            take: REMOVED_TRACK_REVIVAL_POOL_LIMIT,
            select: TRACK_IDENTITY_SELECT,
        });
        const removedTracks = keepTracksWithPaths(removedRows);
        const result = await this.rebindMovedTracks(
            removedTracks,
            candidatePaths,
            true,
        );
        return result.rebound;
    }

    private async scanOneFile(batch: ScanBatch, file: string): Promise<void> {
        const relativePath = path.relative(batch.musicPath, file);
        const existing = batch.tracksByPath.get(relativePath);
        try {
            batch.progress.currentFile = relativePath;
            this.progressCallback?.(batch.progress);
            const stats = await fs.promises.stat(file);
            const changed = existing
                ? recordingChanged(existing, stats)
                : false;
            // A full scan may have filed a library download as a discovery.
            const mustRead = batch.needsDiscBackfill || batch.intoLibrary;
            if (existing && !changed && !mustRead) return;
            await this.processAudioFile(file, relativePath, {
                observed: stats,
                existing,
                changed,
                intoLibrary: batch.intoLibrary,
                albumPromotions: batch.albumPromotions,
            });
            if (existing) {
                batch.result.tracksUpdated++;
                this.touchedArtistIds.add(existing.album.artistId);
            } else {
                batch.result.tracksAdded++;
                batch.newTrackPaths.add(relativePath);
            }
        } catch (error: unknown) {
            if (existing) await this.noteUnreadableTrack(existing, error);
            recordFileError(batch, file, error);
        } finally {
            batch.progress.filesScanned++;
            batch.progress.currentFile = relativePath;
            this.progressCallback?.(batch.progress);
        }
    }

    private async noteUnreadableTrack(
        track: LocalIdentityTrackRow,
        error: unknown,
    ): Promise<void> {
        try {
            await this.markTrackHealthIssue(
                track.id,
                "UNREADABLE_METADATA",
                track.filePath,
                toErrorMessage(error),
            );
        } catch {
            scanLogger.error("Failed to record an unreadable recording");
        }
    }

    private async scanFiles(
        batch: ScanBatch,
        files: readonly string[],
    ): Promise<void> {
        const pending = new Set<Promise<unknown>>();
        for (const file of files) {
            await this.scanQueue.onSizeLessThan(config.scanFileConcurrency * 4);
            const task = this.scanQueue
                .add(() => this.scanOneFile(batch, file))
                .catch((error: unknown) => recordFileError(batch, file, error))
                .finally(() => {
                    pending.delete(task);
                });
            pending.add(task);
        }
        await this.scanQueue.onIdle();
        await Promise.all(pending);
    }

    private async reconcilePaths(
        batch: ScanBatch,
        tracksToRemove: LocalIdentityTrackRow[],
    ): Promise<void> {
        const {
            result,
            newTrackPaths,
            progress: { filesTotal },
        } = batch;
        let reboundTracks = 0;
        let unmatchedTracks = tracksToRemove;
        let revivalCandidatePaths = [...newTrackPaths];
        if (filesTotal > 0 && tracksToRemove.length > 0) {
            const rebindResult = await this.rebindMovedTracks(tracksToRemove, [
                ...newTrackPaths,
            ]);
            unmatchedTracks = rebindResult.unmatched;
            reboundTracks = rebindResult.rebound;
            const consumedPaths = new Set(rebindResult.consumedCandidatePaths);
            revivalCandidatePaths = revivalCandidatePaths.filter(
                (candidatePath) => !consumedPaths.has(candidatePath),
            );
            result.tracksAdded -= reboundTracks;
            result.tracksUpdated += reboundTracks;
        }

        const revivedTracks = await this.reconcileNewPaths(
            batch,
            revivalCandidatePaths,
        );

        if (unmatchedTracks.length > 0) {
            result.tracksRemoved = await this.handleMissingTracks(
                unmatchedTracks,
                filesTotal,
            );
            if (result.tracksRemoved > 0) {
                for (const track of unmatchedTracks) {
                    this.touchedArtistIds.add(track.album.artistId);
                }
            }
        }

        const shouldCleanOrphans =
            tracksToRemove.length === 0 ||
            result.tracksRemoved > 0 ||
            reboundTracks > 0 ||
            revivedTracks > 0;

        if (shouldCleanOrphans) await this.cleanScanOrphans();
    }

    /** Match new files to removed tracks and to federated copies. */
    private async reconcileNewPaths(
        { result, newTrackPaths }: ScanBatch,
        revivalCandidatePaths: readonly string[],
    ): Promise<number> {
        const revivedTracks = await this.reviveRemovedTracks(
            revivalCandidatePaths,
        );
        result.tracksAdded -= revivedTracks;
        result.tracksUpdated += revivedTracks;

        if (config.features.federation && newTrackPaths.size > 0) {
            await this.reconcileFederatedDuplicates([...newTrackPaths]);
        }
        return revivedTracks;
    }

    private async cleanScanOrphans(): Promise<void> {
        // Scan-maintenance admission serializes this pass against scans.
        try {
            const dedupResult = await deduplicateScannerAlbums();
            for (const artistId of dedupResult.affectedArtistIds) {
                this.touchedArtistIds.add(artistId);
            }
        } catch (error: unknown) {
            scanLogger.error(
                "Scanner album deduplication failed; continuing orphan cleanup",
                { error },
            );
        }
        await cleanupOrphanedLibraryEntities();
    }

    private async finishScan(needsDiscBackfill: boolean): Promise<void> {
        // Mark disc-number backfill as done so future scans skip unchanged files normally
        if (needsDiscBackfill) {
            await prisma.systemSettings.updateMany({
                data: { discNoBackfillDone: true },
            });
            scanLogger.info("Completed disc number backfill");
        }

        const touchedArtistIds = [...this.touchedArtistIds].sort();
        if (touchedArtistIds.length > 0) {
            updateArtistCountsInBatches(touchedArtistIds).catch((err) => {
                scanLogger.error("Artist count update failed", { error: err });
            });
        }

        // This unconditional bump covers dedup merges even when orphan cleanup
        // finds nothing to delete and therefore performs no cache bump itself.
        await bumpSearchCacheVersion();
    }

    /** Scans the music directory and updates the database. */
    async scanLibrary(musicPath: string): Promise<ScanResult> {
        const startTime = Date.now();
        this.touchedArtistIds = new Set<string>();
        this.discoveryDownloadIdentities = undefined;
        scanLogger.debug("Starting library scan");

        const audioFiles = await this.findAudioFiles(musicPath);
        scanLogger.debug("Discovered audio files", {
            count: audioFiles.length,
        });
        const scannedPaths = new Set(
            audioFiles.map((file) => path.relative(musicPath, file)),
        );

        // Load active tracks plus removed rows that still own a scanned path.
        const existingTracks = await this.loadTracksForScan(scannedPaths);

        const tracksByPath = new Map(
            existingTracks.map((t) => [t.filePath, t]),
        );

        // Existing tracks default to disc 1 until this one-time backfill runs.
        const settings = await prisma.systemSettings.findFirst();
        const needsDiscBackfill = !(settings?.discNoBackfillDone ?? false);
        if (needsDiscBackfill) {
            scanLogger.info(
                "Reading disc metadata from all files for backfill",
            );
        }

        const batch = createScanBatch(
            musicPath,
            audioFiles.length,
            tracksByPath,
            needsDiscBackfill,
        );
        const { result } = batch;
        await this.scanFiles(batch, audioFiles);
        const unseen = existingTracks.filter(
            (track) =>
                !isTrackRemoved(track) && !scannedPaths.has(track.filePath),
        );
        // An empty folder removes nothing, so it needs no second look.
        const missing =
            audioFiles.length > 0
                ? await keepMissingFiles(musicPath, unseen)
                : unseen;
        await this.reconcilePaths(batch, missing);
        result.duration = Date.now() - startTime;
        scanLogger.debug("Library scan complete", {
            added: result.tracksAdded,
            updated: result.tracksUpdated,
            removed: result.tracksRemoved,
            durationMs: result.duration,
        });
        await this.finishScan(needsDiscBackfill);
        return result;
    }

    /**
     * Add or refresh only the named files, relative to `musicPath`. Finding
     * missing tracks, cleaning orphans and the disc-number backfill need the
     * whole library, so this scan never does them. Run it on the scan queue.
     */
    async scanKnownFiles(
        musicPath: string,
        relativePaths: readonly string[],
        options: { intoLibrary?: boolean } = {},
    ): Promise<ScanResult> {
        const startTime = Date.now();
        const files = resolveKnownFiles(musicPath, relativePaths);
        this.touchedArtistIds = new Set<string>();
        this.discoveryDownloadIdentities = undefined;
        const existingTracks = await this.loadTracksByPaths(
            files.map((file) => path.relative(musicPath, file)),
        );
        const batch = createScanBatch(
            musicPath,
            files.length,
            new Map(existingTracks.map((track) => [track.filePath, track])),
            false,
        );
        batch.intoLibrary = options.intoLibrary === true;
        await this.scanFiles(batch, await this.keepRegularFiles(batch, files));
        await this.reconcileNewPaths(batch, [...batch.newTrackPaths]);
        await this.finishScan(false);
        batch.result.duration = Date.now() - startTime;
        scanLogger.debug("Known file scan complete", {
            files: files.length,
            added: batch.result.tracksAdded,
            updated: batch.result.tracksUpdated,
        });
        return batch.result;
    }

    /** Drop links and other entries that a full scan would not index. */
    private async keepRegularFiles(
        batch: ScanBatch,
        files: readonly string[],
    ): Promise<string[]> {
        const regular: string[] = [];
        for (const file of files) {
            const { kind } = await lookUpLibraryFile(batch.musicPath, file);
            if (kind === "file") regular.push(file);
            else
                recordFileError(
                    batch,
                    file,
                    kind === "missing"
                        ? "File is missing"
                        : "Not a regular library file",
                );
        }
        return regular;
    }

    private dedupIdentity(track: {
        audioHash: string | null;
        recordingMbid: string | null;
        isrc: string | null;
        discNo: number;
        trackNo: number;
        album: { rgMbid: string };
    }): FederationDedupIdentity {
        return { ...track, albumRgMbid: track.album.rgMbid };
    }

    private async reconcileFederatedTrack(
        local: FederationLocalIdentityTrackRow,
    ): Promise<void> {
        const candidates = await this.loadFederatedDedupCandidates(local);
        let confidence: number | null = null;
        for (
            let index = 0;
            index < MAX_FEDERATED_DEDUP_TOTAL_CANDIDATES &&
            index < candidates.length;
            index += 1
        ) {
            const candidateConfidence = federationDedupConfidence(
                this.dedupIdentity(local),
                this.dedupIdentity(candidates[index]),
            );
            if (candidateConfidence === null) continue;
            const updated = await prisma.track.updateMany({
                where: { id: candidates[index].id, dedupPinned: false },
                data: { dedupOfTrackId: local.id },
            });
            if (updated.count !== 1) continue;
            confidence = Math.max(confidence ?? 0, candidateConfidence);
        }
        if (confidence === null) return;
        await trackMappingService.createMapping({
            trackId: local.id,
            confidence,
            source: "federation",
        });
    }

    private async loadFederatedCandidates(
        identityWhere: Prisma.TrackWhereInput,
    ): Promise<IdentityTrackRow[]> {
        return prisma.track.findMany({
            where: {
                ...identityWhere,
                origin: "FEDERATED",
                removedAt: null,
                dedupPinned: false,
                AND: {
                    OR: [
                        { dedupOfTrackId: null },
                        { dedupOfTrack: { removedAt: { not: null } } },
                    ],
                },
            },
            orderBy: { id: "asc" },
            take: MAX_FEDERATED_DEDUP_CANDIDATES,
            select: TRACK_IDENTITY_SELECT,
        });
    }

    private federatedDedupQueries(
        local: FederationLocalIdentityTrackRow,
    ): Prisma.TrackWhereInput[] {
        const queries: Prisma.TrackWhereInput[] = [];
        if (local.audioHash) queries.push({ audioHash: local.audioHash });
        if (local.recordingMbid) {
            queries.push({ recordingMbid: local.recordingMbid });
        }
        if (local.isrc) queries.push({ isrc: local.isrc });
        const positional = this.positionalFederatedQuery(local);
        if (positional) queries.push(positional);
        return queries;
    }

    private positionalFederatedQuery(
        local: FederationLocalIdentityTrackRow,
    ): Prisma.TrackWhereInput | null {
        if (local.album.location !== "LIBRARY") return null;
        const encodedRgMbid = Buffer.from(local.album.rgMbid).toString(
            "base64url",
        );
        return {
            discNo: local.discNo,
            trackNo: local.trackNo,
            album: {
                location: "FEDERATED",
                OR: [
                    { rgMbid: local.album.rgMbid },
                    {
                        AND: [
                            { rgMbid: { startsWith: "federation:" } },
                            { rgMbid: { endsWith: `:${encodedRgMbid}` } },
                        ],
                    },
                ],
            },
        };
    }

    private async loadFederatedDedupCandidates(
        local: FederationLocalIdentityTrackRow,
    ): Promise<IdentityTrackRow[]> {
        const queries = this.federatedDedupQueries(local);
        const candidatesById = new Map<string, IdentityTrackRow>();
        for (let index = 0; index < MAX_FEDERATED_DEDUP_TIERS; index += 1) {
            const query = queries[index];
            if (!query) break;
            const candidates = await this.loadFederatedCandidates(query);
            for (
                let candidateIndex = 0;
                candidateIndex < MAX_FEDERATED_DEDUP_CANDIDATES &&
                candidateIndex < candidates.length;
                candidateIndex += 1
            ) {
                const candidate = candidates[candidateIndex];
                candidatesById.set(candidate.id, candidate);
            }
        }
        return [...candidatesById.values()];
    }

    private async reconcileFederatedDuplicates(
        newTrackPaths: string[],
    ): Promise<void> {
        const tracks = await processBatched(
            newTrackPaths,
            TRACK_PATH_QUERY_BATCH_SIZE,
            (batch) =>
                prisma.track.findMany({
                    where: {
                        filePath: { in: batch },
                        origin: "LOCAL",
                        removedAt: null,
                    },
                    orderBy: { id: "asc" },
                    select: FEDERATION_RECONCILIATION_TRACK_SELECT,
                }),
        );
        for (let index = 0; index < tracks.length; index += 1) {
            await this.reconcileFederatedTrack(tracks[index]);
        }
    }

    /**
     * Check if a file path is within the discovery folder
     * Discovery albums are stored in paths like "discovery/Artist/Album/track.flac"
     * or "Discover/Artist/Album/track.flac" (case-insensitive)
     */
    private isDiscoveryPath(relativePath: string): boolean {
        const normalizedPath = relativePath.toLowerCase().replace(/\\/g, "/");
        // Check if path starts with "discovery/" or "discover/"
        return (
            normalizedPath.startsWith("discovery/") ||
            normalizedPath.startsWith("discover/")
        );
    }

    /**
     * Normalize string for matching - handles encoding differences between
     * file metadata and database records
     */
    private normalizeForMatching(str: string): string {
        return str
            .toLowerCase()
            .trim()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "") // Remove diacritics (café → cafe)
            .replace(/[''´`]/g, "'") // Normalize apostrophes
            .replace(/[""„]/g, '"') // Normalize quotes
            .replace(/[–—−]/g, "-") // Normalize dashes
            .replace(/\s+/g, " ") // Collapse whitespace
            .replace(/[^\w\s'"-]/g, ""); // Remove other special chars
    }

    private loadDiscoveryDownloadIdentities(): Promise<
        DiscoveryDownloadIdentity[]
    > {
        if (this.discoveryDownloadIdentities) {
            return this.discoveryDownloadIdentities;
        }
        let identities: Promise<DiscoveryDownloadIdentity[]>;
        identities = prisma.downloadJob
            .findMany({
                where: {
                    discoveryBatchId: { not: null },
                    status: { in: ["pending", "processing", "completed"] },
                },
                select: DISCOVERY_DOWNLOAD_SELECT,
            })
            .catch((error: unknown) => {
                if (this.discoveryDownloadIdentities === identities) {
                    this.discoveryDownloadIdentities = undefined;
                }
                throw error;
            });
        this.discoveryDownloadIdentities = identities;
        return identities;
    }

    /**
     * Check if an album is part of a discovery download by matching artist name + album title.
     * Uses multi-pass matching: exact match first, then partial match as fallback.
     */
    private async isDiscoveryDownload(
        artistName: string,
        albumTitle: string,
    ): Promise<boolean> {
        if (!artistName || !albumTitle) return false;

        const normalizedArtist = this.normalizeForMatching(artistName);
        const normalizedAlbum = this.normalizeForMatching(albumTitle);

        // Also try with primary artist extracted (handles "Artist A feat. Artist B")
        const primaryArtist = extractPrimaryArtist(artistName);
        const normalizedPrimaryArtist =
            this.normalizeForMatching(primaryArtist);

        logger.debug(
            `[Scanner] Checking discovery: "${artistName}" -> "${normalizedArtist}"`,
        );
        if (primaryArtist !== artistName) {
            logger.debug(
                `[Scanner]   Primary artist: "${primaryArtist}" -> "${normalizedPrimaryArtist}"`,
            );
        }
        logger.debug(
            `[Scanner]   Album: "${albumTitle}" -> "${normalizedAlbum}"`,
        );

        const discoveryJobs = await this.loadDiscoveryDownloadIdentities();

        logger.debug(
            `[Scanner]   Found ${discoveryJobs.length} discovery jobs to check`,
        );

        // Pass 1: Exact match after normalization
        for (const job of discoveryJobs) {
            const metadata = job.metadata as any;
            const jobArtist = this.normalizeForMatching(
                metadata?.artistName || "",
            );
            const jobAlbum = this.normalizeForMatching(
                metadata?.albumTitle || "",
            );

            if (
                (jobArtist === normalizedArtist ||
                    jobArtist === normalizedPrimaryArtist) &&
                jobAlbum === normalizedAlbum
            ) {
                logger.debug(`[Scanner] EXACT MATCH: job ${job.id}`);
                return true;
            }
        }

        // Pass 2: Partial match fallback (handles "Album" vs "Album (Deluxe)")
        for (const job of discoveryJobs) {
            const metadata = job.metadata as any;
            const jobArtist = this.normalizeForMatching(
                metadata?.artistName || "",
            );
            const jobAlbum = this.normalizeForMatching(
                metadata?.albumTitle || "",
            );

            // Try matching both full artist name and extracted primary artist
            const artistMatch =
                jobArtist === normalizedArtist ||
                jobArtist === normalizedPrimaryArtist ||
                normalizedArtist.includes(jobArtist) ||
                jobArtist.includes(normalizedArtist) ||
                normalizedPrimaryArtist.includes(jobArtist) ||
                jobArtist.includes(normalizedPrimaryArtist);
            const albumMatch =
                jobAlbum === normalizedAlbum ||
                normalizedAlbum.includes(jobAlbum) ||
                jobAlbum.includes(normalizedAlbum);

            if (artistMatch && albumMatch) {
                logger.debug(`[Scanner] PARTIAL MATCH: job ${job.id}`);
                logger.debug(`[Scanner]   Job: "${jobArtist}" - "${jobAlbum}"`);
                return true;
            }
        }

        // Pass 3: Album-only match (handles featured artists on discovery albums)
        // If the album title matches exactly, this track is likely a featured artist on a discovery album
        for (const job of discoveryJobs) {
            const metadata = job.metadata as any;
            const jobAlbum = this.normalizeForMatching(
                metadata?.albumTitle || "",
            );

            if (jobAlbum === normalizedAlbum && normalizedAlbum.length > 3) {
                logger.debug(
                    `[Scanner] ALBUM-ONLY MATCH (featured artist): job ${job.id}`,
                );
                logger.debug(
                    `[Scanner]   Track artist "${normalizedArtist}" is likely featured on "${jobAlbum}"`,
                );
                return true;
            }
        }

        // Pass 4: Check DiscoveryAlbum table (for already processed albums) by album title
        const discoveryAlbumByTitle = await prisma.discoveryAlbum.findFirst({
            where: {
                albumTitle: { equals: albumTitle, mode: "insensitive" },
                status: { in: ["ACTIVE", "LIKED"] },
            },
        });

        if (discoveryAlbumByTitle) {
            logger.debug(
                `[Scanner] DiscoveryAlbum match (by title): ${discoveryAlbumByTitle.id}`,
            );
            return true;
        }

        // Pass 5: Check if artist name matches any discovery album
        // This catches cases where Lidarr downloads a different album than requested
        // e.g., requested "Broods - Broods" but got "Broods - Evergreen"
        const discoveryAlbumByArtist = await prisma.discoveryAlbum.findFirst({
            where: {
                artistName: { equals: artistName, mode: "insensitive" },
                status: { in: ["ACTIVE", "LIKED", "DELETED"] }, // Include DELETED to catch cleanup scenarios
            },
        });

        if (discoveryAlbumByArtist) {
            // Double-check: only match if this artist has NO library albums yet
            // This prevents marking albums from artists that exist in both library and discovery
            const existingLibraryAlbum = await prisma.album.findFirst({
                where: {
                    artist: {
                        name: { equals: artistName, mode: "insensitive" },
                    },
                    location: "LIBRARY",
                },
            });

            if (!existingLibraryAlbum) {
                logger.debug(
                    `[Scanner] DiscoveryAlbum match (by artist): ${discoveryAlbumByArtist.id}`,
                );
                logger.debug(
                    `[Scanner]   Artist "${artistName}" is a discovery-only artist`,
                );
                return true;
            }
        }

        logger.debug(`[Scanner] No discovery match found`);
        return false;
    }

    /**
     * Find all audio files in a directory.
     */
    private async findAudioFiles(dirPath: string): Promise<string[]> {
        const files: string[] = [];
        const worklist: Array<{ dir: string; depth: number }> = [
            { dir: dirPath, depth: 0 },
        ];

        while (worklist.length > 0) {
            const current = worklist.pop();
            if (!current) {
                break;
            }
            if (current.depth > MAX_SCAN_DEPTH) {
                logger.warn(
                    `[Scanner] Skipping directory beyond maximum scan depth: ${current.dir}`,
                );
                continue;
            }
            const entries = await fs.promises.readdir(current.dir, {
                withFileTypes: true,
            });

            for (const entry of entries) {
                if (entry.isSymbolicLink()) {
                    continue;
                }
                const fullPath = path.join(current.dir, entry.name);

                if (entry.isDirectory()) {
                    if (entry.name.startsWith(".")) {
                        continue;
                    }
                    worklist.push({
                        dir: fullPath,
                        depth: current.depth + 1,
                    });
                } else if (entry.isFile()) {
                    const ext = path.extname(entry.name).toLowerCase();
                    if (AUDIO_EXTENSIONS.has(ext)) {
                        files.push(fullPath);
                    }
                }
            }
        }

        return files;
    }

    private async isDiscoveryRelease(
        relativePath: string,
        artist: ScanArtist,
        albumTitle: string,
    ): Promise<boolean> {
        const fromJob = await this.isDiscoveryDownload(
            artist.artistName,
            albumTitle,
        );
        if (this.isDiscoveryPath(relativePath) || fromJob) return true;
        const albums = await prisma.album.groupBy({
            where: {
                artistId: artist.artistId,
                location: { in: ["DISCOVER", "LIBRARY"] },
            },
            by: ["location"],
        });
        const discoveryOnly =
            albums.some((row) => row.location === "DISCOVER") &&
            !albums.some((row) => row.location === "LIBRARY");
        if (discoveryOnly)
            scanLogger.debug(
                `Discovery-only artist detected: ${artist.artistName}`,
            );
        return discoveryOnly;
    }

    private async fillMissingCover(
        absolutePath: string,
        album: AlbumResolution["album"],
        input: AlbumCoverInput,
    ): Promise<void> {
        const cover = this.coverArtExtractor;
        if (!cover || !needsCover(cover.root, album.coverUrl)) return;
        const file = await cover.extractor.extractCoverArt(
            absolutePath,
            album.id,
        );
        if (!file) {
            await saveProviderCover(album.id, input);
            return;
        }
        await prisma.album.update({
            where: { id: album.id },
            data: { coverUrl: `native:${file}` },
        });
    }

    private async resolveRecordingAlbum(
        recording: ScanRecording,
        artist: ScanArtist,
        paths: { relative: string; absolute: string },
        { albumPromotions, intoLibrary }: RecordingPlan,
    ): Promise<string> {
        const { albumMbid, albumTitle, year } = recording;
        const { artistId, artistName } = artist;
        const isDiscoveryAlbum =
            !intoLibrary &&
            (await this.isDiscoveryRelease(paths.relative, artist, albumTitle));
        const key = albumMbid
            ? `mbid:${albumMbid}`
            : `title:${artistId}:${normalizeForExactKey(albumTitle)}`;
        const { album, wasMissing } = await this.resolveOnce(
            this.albumResolutions,
            key,
            () =>
                resolveScannerAlbum({
                    albumMbid,
                    albumPromotions,
                    albumTitle,
                    artistId,
                    isDiscoveryAlbum,
                    year,
                }),
        );
        if (wasMissing) {
            await this.fillMissingCover(paths.absolute, album, {
                artistName,
                albumTitle,
                rgMbid: albumMbid,
            });
        }
        if (!isDiscoveryAlbum) {
            if (album.location !== "LIBRARY")
                scanLogger.info("Promoting album to library after local scan", {
                    albumId: album.id,
                });
            await this.promoteNativeAlbumOnce(
                { ...album, artistId },
                albumPromotions,
            );
        }
        return album.id;
    }

    /** Import one validated recording and preserve replacement and revival decisions. */
    private async processAudioFile(
        absolutePath: string,
        relativePath: string,
        plan: RecordingPlan = { changed: false, albumPromotions: new Map() },
    ): Promise<void> {
        const { existing, changed } = plan;
        const existingAudioHash = existing?.audioHash ?? null;
        const computeHash = changed || !existingAudioHash;
        const recording = await readScanRecording(
            absolutePath,
            relativePath,
            plan.observed,
        );
        const artist = await resolveRecordingArtist(recording.artist);
        const albumId = await this.resolveRecordingAlbum(
            recording,
            artist,
            { absolute: absolutePath, relative: relativePath },
            plan,
        );
        const hash = await scanHash(
            absolutePath,
            computeHash,
            existingAudioHash,
        );
        if (computeHash && plan.observed)
            await confirmScanSource(absolutePath, plan.observed);
        const fields = { albumId, ...recording.fields, ...hash.fields };
        await persistScannedTrack(
            {
                where: { filePath: relativePath },
                create: { ...fields, filePath: relativePath, origin: "LOCAL" },
                update: { ...fields, removedAt: null },
            },
            albumId,
            recording.fields.duration,
            {
                contentChangeDetected: changed,
                storedAudioHash: existingAudioHash,
                computedAudioHash: hash.computed,
                previousAlbumId: existing?.albumId ?? null,
                previousDuration: existing?.duration ?? null,
                revival: existing ? isTrackRemoved(existing) : false,
            },
            (trackId) => this.clearTrackHealthIssue(trackId),
            () => this.touchedArtistIds.add(artist.artistId),
        );
    }
}
