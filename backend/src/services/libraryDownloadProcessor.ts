/** Shared orchestration for provider-backed library album downloads. */

import { logger as rootLogger } from "../utils/logger";
import {
    AlbumAttemptEnded,
    AlbumPersistenceError,
    openAlbumAttempt,
    type SaveAlbumAttempt,
} from "./download/albumAttempt";
import {
    awaitingAlbumReceipt,
    submittedAlbumSource,
} from "./download/albumSubmission";
import { requestCoalescedLibraryScan } from "./coalescedLibraryScan";
import type { DownloadSource } from "./downloadSourcePolicy";
import { simpleDownloadManager } from "./simpleDownloadManager";
import { musicBrainzService } from "./musicbrainz";
import { classifyDownloadCompleteness } from "./albumDownloadCompleteness";
import {
    type AlbumReleaseKind,
    readAlbumReleaseKind,
} from "./albumReleaseKind";

const logger = rootLogger.child("LibraryDownloadProcessor");

type DownloadMetadata = Record<string, unknown>;
type PeerFallbackOptions = LibraryAlbumDownloadOptions & {
    isFallback: true;
};

interface DownloadContext {
    save: SaveAlbumAttempt;
    jobId: string;
    metadata: DownloadMetadata;
    albumMbid: string | null;
}

interface ProcessorContext extends DownloadContext {
    artistName: string;
    albumTitle: string;
    userId: string;
    isFallback: boolean;
    fallbackSource?: DownloadSource;
}

interface ResultSummary {
    failedTitles?: string[];
    statusText: string;
    metadata: DownloadMetadata;
}

/** Controls hand-off behavior when a processor is itself a fallback. */
export interface LibraryAlbumDownloadOptions {
    isFallback?: boolean;
    fallbackSource?: DownloadSource;
}

/** Defines provider-specific steps and text for the shared processor. */
export interface LibraryDownloadProcessorConfig<TMatch, TResult> {
    sourceKey: string;
    sourceLabel: string;
    searchingStatusText: string;
    failedError: string;
    failedStatusText: string;
    resumeMatch?: (metadata: DownloadMetadata) => TMatch | null;
    findMatch: (
        artistName: string,
        albumTitle: string,
        releaseKind: AlbumReleaseKind | null,
    ) => Promise<TMatch | null>;
    download: (match: TMatch, context: DownloadContext) => Promise<TResult>;
    resultSummary: (match: TMatch, result: TResult) => ResultSummary;
    readDownloadedCount: (result: TResult) => number | null;
    fallbackPeer: {
        sourceKey: string;
        run: (
            jobId: string,
            artistName: string,
            albumTitle: string,
            userId: string,
            options: PeerFallbackOptions,
        ) => Promise<void>;
    };
    logFallbackSelection: boolean;
    scanSource: string;
    onScanQueued?: (result: TResult) => Promise<void> | void;
}

function withoutFailureMetadata(metadata: DownloadMetadata): DownloadMetadata {
    const {
        failedAt: _failedAt,
        partial: _partial,
        ...retainedMetadata
    } = metadata;
    return retainedMetadata;
}

function persistedExpectedTracks(metadata: DownloadMetadata): number | null {
    const value = metadata.expectedTracks;
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : null;
}

function resolveAlbumMbid(
    targetMbid: string | undefined,
    metadata: DownloadMetadata,
): string | null {
    if (targetMbid) return targetMbid;
    const legacyMbid = metadata.albumMbid;
    return typeof legacyMbid === "string" && legacyMbid ? legacyMbid : null;
}

function warnExpectedTracksUnavailable(
    config: { sourceKey: string },
    context: DownloadContext,
    reason: string,
): void {
    logger.warn("Album completeness verification skipped", {
        jobId: context.jobId,
        source: config.sourceKey,
        albumMbid: context.albumMbid ?? undefined,
        reason,
    });
}

async function resolveExpectedTracks<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: DownloadContext,
): Promise<number | null> {
    const persisted = persistedExpectedTracks(context.metadata);
    if (persisted !== null) return persisted;
    if (!context.albumMbid) {
        warnExpectedTracksUnavailable(
            config,
            context,
            "Album MusicBrainz ID is missing",
        );
        return null;
    }
    let expectedTracks: number;
    try {
        expectedTracks = await musicBrainzService.getExpectedTrackCount(
            context.albumMbid,
        );
    } catch {
        warnExpectedTracksUnavailable(
            config,
            context,
            "MusicBrainz expected-count lookup failed",
        );
        return null;
    }
    if (!Number.isSafeInteger(expectedTracks) || expectedTracks <= 0) {
        warnExpectedTracksUnavailable(
            config,
            context,
            "MusicBrainz returned no expected track count",
        );
        return null;
    }
    await context.save({
        expectedTracks,
    });
    return expectedTracks;
}

/**
 * Read the kind of the requested release group. Null when it is not known, which
 * leaves the choice to artist and title.
 */
async function resolveReleaseKind({
    albumMbid,
    jobId,
}: DownloadContext): Promise<AlbumReleaseKind | null> {
    if (!albumMbid) return null;
    try {
        const releaseGroup =
            await musicBrainzService.getReleaseGroup(albumMbid);
        return readAlbumReleaseKind(releaseGroup?.["primary-type"]);
    } catch {
        logger.warn("Album kind lookup failed", { jobId, albumMbid });
        return null;
    }
}

async function markSearching<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    save: SaveAlbumAttempt,
): Promise<void> {
    await save(
        {
            currentSource: config.sourceKey,
            statusText: config.searchingStatusText,
        },
        {
            status: "processing",
            error: null,
        },
    );
}

async function markSearchMissHandOff<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    save: SaveAlbumAttempt,
    fallback: string,
): Promise<void> {
    await save({
        currentSource: fallback,
        ...(fallback === "lidarr"
            ? { startedAt: new Date().toISOString() }
            : {}),
        statusText: `${config.sourceLabel} not found → ${fallback}`,
    });
}

async function handOffToManager<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
): Promise<void> {
    const result = await simpleDownloadManager.startDownload(
        context.jobId,
        context.artistName,
        context.albumTitle,
        context.albumMbid ?? "",
        context.userId,
        false,
        typeof context.metadata.artistMbid === "string"
            ? context.metadata.artistMbid
            : undefined,
    );
    if (result.success) return;
    logger.error("Lidarr fallback failed", {
        jobId: context.jobId,
        source: config.sourceKey,
    });
}

async function handOffToPeer<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
): Promise<void> {
    const options: PeerFallbackOptions = { isFallback: true };
    await config.fallbackPeer.run(
        context.jobId,
        context.artistName,
        context.albumTitle,
        context.userId,
        options,
    );
}

async function dispatchHandOff<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    fallback: DownloadSource,
    context: ProcessorContext,
): Promise<void> {
    if (fallback === config.fallbackPeer.sourceKey) {
        await handOffToPeer(config, context);
        return;
    }
    if (fallback === "soulseek") {
        const { processSoulseekDownload } =
            await import("./soulseekLibraryDownload");
        await processSoulseekDownload(
            context.jobId,
            context.artistName,
            context.albumTitle,
            context.userId,
        );
        return;
    }
    if (fallback === "lidarr") {
        await handOffToManager(config, context);
    }
}

async function handOffSearchMiss<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
): Promise<boolean> {
    const selectedFallback = context.fallbackSource;
    if (!selectedFallback || context.isFallback) return false;
    if (config.logFallbackSelection) {
        logger.debug(
            `[${config.sourceLabel}] Album not found, falling back to ${selectedFallback}`,
        );
    }
    await markSearchMissHandOff(config, context.save, selectedFallback);
    await dispatchHandOff(config, selectedFallback, context);
    return true;
}

async function completeJob<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: DownloadContext,
    match: TMatch,
    result: TResult,
    expectedTracks: number | null,
): Promise<void> {
    const summary = config.resultSummary(match, result);
    await context.save(
        (current) => ({
            ...withoutFailureMetadata(current),
            currentSource: config.sourceKey,
            statusText: summary.statusText,
            ...summary.metadata,
            ...(expectedTracks === null ? {} : { expectedTracks }),
        }),
        {
            status: "completed",
            completedAt: new Date(),
            error: null,
        },
    );
}

async function failPartialJob<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: DownloadContext,
    match: TMatch,
    result: TResult,
    downloadedTracks: number,
    expectedTracks: number,
): Promise<void> {
    const summary = config.resultSummary(match, result);
    const failed = summary.failedTitles?.join(", ");
    const statusText = `Partial download: ${downloadedTracks}/${expectedTracks} tracks` +
        (failed ? `. Failed: ${failed}` : "");
    logger.warn("Album download is incomplete", {
        jobId: context.jobId,
        source: config.sourceKey,
        downloadedTracks,
        expectedTracks,
    });
    await context.save(
        (current) => ({
            ...current,
            currentSource: config.sourceKey,
            statusText,
            ...summary.metadata,
            expectedTracks,
            partial: true,
            failedAt: new Date().toISOString(),
        }),
        { status: "failed", error: statusText, completedAt: new Date() },
    );
}

async function settleJob<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: DownloadContext,
    match: TMatch,
    result: TResult,
    expectedTracks: number | null,
): Promise<void> {
    const downloadedTracks = config.readDownloadedCount(result);
    const completeness = classifyDownloadCompleteness(
        downloadedTracks,
        expectedTracks,
    );
    if (
        completeness === "partial" &&
        downloadedTracks !== null &&
        expectedTracks !== null
    ) {
        await failPartialJob(
            config,
            context,
            match,
            result,
            downloadedTracks,
            expectedTracks,
        );
        return;
    }
    await completeJob(config, context, match, result, expectedTracks);
}

async function failJob<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    save: SaveAlbumAttempt,
): Promise<void> {
    await save(
        {
            currentSource: config.sourceKey,
            statusText: config.failedStatusText,
            failedAt: new Date().toISOString(),
        },
        {
            status: "failed",
            error: config.failedError,
            completedAt: new Date(),
        },
    );
}

async function searchAlbum<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
): Promise<TMatch | null> {
    const releaseKind = await resolveReleaseKind(context);
    // This save stops a job that ended during the lookup.
    await markSearching(config, context.save);
    return config.findMatch(
        context.artistName,
        context.albumTitle,
        releaseKind,
    );
}

async function runAttempt<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
    expectedTracks: number | null,
): Promise<TResult | null> {
    const match =
        config.resumeMatch?.(context.metadata) ??
        (await searchAlbum(config, context));
    if (!match) {
        if (await handOffSearchMiss(config, context)) return null;
        throw new Error(
            `Album not found on ${config.sourceLabel}: ${context.artistName} - ${context.albumTitle}`,
        );
    }
    const result = await config.download(match, {
        save: context.save,
        jobId: context.jobId,
        metadata: context.metadata,
        albumMbid: context.albumMbid,
    });
    await settleJob(config, context, match, result, expectedTracks);
    return result;
}

async function queueLibraryScanSafely<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    jobId: string,
    userId: string,
    result: TResult,
): Promise<void> {
    try {
        await requestCoalescedLibraryScan(userId, config.scanSource);
        await config.onScanQueued?.(result);
    } catch {
        logger.warn(
            `${config.sourceLabel} library scan enqueue failed; download status remains unchanged`,
            { jobId, source: config.sourceKey },
        );
    }
}

async function handleAttemptFailure<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    context: ProcessorContext,
    error: unknown,
): Promise<void> {
    if (error instanceof AlbumAttemptEnded) return;
    if (error instanceof AlbumPersistenceError) throw error;
    logger.error("Album download failed", {
        source: config.sourceKey,
        jobId: context.jobId,
    });
    try {
        await failJob(config, context.save);
    } catch (writeError) {
        if (!(writeError instanceof AlbumAttemptEnded)) throw writeError;
    }
}

function withoutTidalSubmission({
    tidalAlbumId,
    albumSubmittedAt,
    ...rest
}: DownloadMetadata): DownloadMetadata {
    return rest;
}

/** Run one provider-backed library album search, download, and scan request. */
export async function runLibraryAlbumDownload<TMatch, TResult>(
    config: LibraryDownloadProcessorConfig<TMatch, TResult>,
    jobId: string,
    artistName: string,
    albumTitle: string,
    userId: string,
    options: LibraryAlbumDownloadOptions = {},
): Promise<void> {
    const attempt = await openAlbumAttempt(jobId, userId);
    if (!attempt || awaitingAlbumReceipt(attempt.metadata, Date.now())) return;
    const submitted = submittedAlbumSource(attempt.metadata);
    if (submitted === "youtube" && submitted !== config.sourceKey) return;
    const context = {
        jobId,
        artistName,
        albumTitle,
        userId,
        save: attempt.save,
        metadata: attempt.metadata,
        albumMbid: resolveAlbumMbid(attempt.targetMbid, attempt.metadata),
        isFallback: options.isFallback === true,
        fallbackSource: options.fallbackSource,
    };
    let result: TResult | null;
    try {
        // TIDAL has no receipt to poll. Retire the expired submission before searching again.
        if (submitted === "tidal") {
            await attempt.save(withoutTidalSubmission);
            context.metadata = withoutTidalSubmission(context.metadata);
        }
        const expectedTracks = await resolveExpectedTracks(config, context);
        result = await runAttempt(config, context, expectedTracks);
    } catch (error: unknown) {
        await handleAttemptFailure(config, context, error);
        return;
    }
    if (result === null) return;
    await queueLibraryScanSafely(config, jobId, userId, result);
}
