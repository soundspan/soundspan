/** YouTube Music album search, sidecar job orchestration, and library scanning. */

import {
    type LibraryAlbumDownloadOptions,
    type LibraryDownloadProcessorConfig,
    runLibraryAlbumDownload,
} from "./libraryDownloadProcessor";
import {
    AlbumAttemptEnded,
    type SaveAlbumAttempt,
} from "./download/albumAttempt";
import {
    requireBrowseId,
    resumeYoutubeAlbum,
    type YoutubeAlbumReceipt,
} from "./download/youtubeAlbumTransfer";
import { persistMissingAlbumTracks } from "./metadata/catalogPersistence";
import { isValidMbid } from "../utils/musicIds";
import { logger } from "../utils/logger";
import { type AlbumMatchRequest, pickBestAlbumMatch } from "./albumMatchPolicy";
import {
    type AlbumReleaseKind,
    readAlbumReleaseKind,
} from "./albumReleaseKind";
import { buildAlbumSearchQueries } from "./albumSearchQueries";
import {
    type YtAlbumDownloadJobStatus,
    type YtDownloadStatusSnapshot,
    watchYouTubeDownloadJobUntilTerminal,
    youtubeDownloadService,
} from "./youtubeDownload";

const youtubeLibraryDownloadLogger = logger.child("YoutubeLibraryDownload");

interface AlbumSearchCandidate {
    browseId: string;
    title: string;
    artists: string[];
    releaseKind: AlbumReleaseKind | null;
}

interface CandidateArtist {
    candidate: AlbumSearchCandidate;
    artistName: string;
}

interface AlbumBrowseIdSearchAttempt {
    browseId: string | null;
    candidateCount: number;
}

/** Controls hand-off behavior when this processor is itself a fallback. */
export type YoutubeLibraryDownloadOptions = LibraryAlbumDownloadOptions;

function asAlbumSearchCandidate(value: unknown): AlbumSearchCandidate | null {
    if (!value || typeof value !== "object") return null;
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.browseId !== "string" || !candidate.browseId) {
        return null;
    }
    return {
        browseId: candidate.browseId,
        title: typeof candidate.title === "string" ? candidate.title : "",
        artists: Array.isArray(candidate.artists)
            ? candidate.artists.filter(
                  (artist): artist is string => typeof artist === "string",
              )
            : [],
        releaseKind: readAlbumReleaseKind(candidate.releaseKind),
    };
}

function selectAlbumBrowseId(
    candidates: AlbumSearchCandidate[],
    request: AlbumMatchRequest,
): string | null {
    const candidateArtists = candidates.flatMap((candidate) =>
        candidate.artists.map((candidateArtist) => ({
            candidate,
            artistName: candidateArtist,
        })),
    );
    const match = pickBestAlbumMatch(
        request,
        candidateArtists,
        ({ candidate, artistName: candidateArtist }: CandidateArtist) => ({
            artistName: candidateArtist,
            albumTitle: candidate.title,
            releaseKind: candidate.releaseKind,
        }),
    );
    if (match) return match.candidate.browseId;
    return null;
}

async function findAlbumBrowseIdForQuery(
    query: string,
    request: AlbumMatchRequest,
): Promise<AlbumBrowseIdSearchAttempt> {
    const result = await youtubeDownloadService.searchAlbums(query);
    const candidates = Array.isArray(result)
        ? result
              .map(asAlbumSearchCandidate)
              .filter(
                  (candidate): candidate is AlbumSearchCandidate =>
                      candidate !== null,
              )
        : [];
    return {
        browseId: selectAlbumBrowseId(candidates, request),
        candidateCount: candidates.length,
    };
}

/** Find the best public album-search result using TIDAL-compatible matching. */
export async function findAlbumBrowseId(
    artistName: string,
    albumTitle: string,
    releaseKind: AlbumReleaseKind | null = null,
): Promise<string | null> {
    const queries = buildAlbumSearchQueries(artistName, albumTitle);
    let candidateCount = 0;
    for (const query of queries) {
        const attempt = await findAlbumBrowseIdForQuery(query, {
            artistName,
            albumTitle,
            releaseKind,
        });
        candidateCount += attempt.candidateCount;
        if (attempt.browseId) return attempt.browseId;
    }
    youtubeLibraryDownloadLogger.debug("No acceptable album match found", {
        artistName,
        albumTitle,
        releaseKind,
        candidateCount,
        queryCount: queries.length,
    });
    return null;
}

type AlbumMatch = { browseId: string } | YoutubeAlbumReceipt;

async function findAlbum(
    artistName: string,
    albumTitle: string,
    releaseKind: AlbumReleaseKind | null,
): Promise<AlbumMatch | null> {
    const browseId = await findAlbumBrowseId(
        artistName,
        albumTitle,
        releaseKind,
    );
    return browseId ? { browseId: requireBrowseId(browseId) } : null;
}

async function submitAlbum(
    save: SaveAlbumAttempt,
    browseId: string,
    albumMbid: string | null,
): Promise<YoutubeAlbumReceipt> {
    // Reserve the submission before POST. A worker that loses the response
    // must not submit another transfer for the same attempt.
    await save({
        youtubeAlbumBrowseId: browseId,
        albumSubmittedAt: new Date().toISOString(),
        statusText: "Starting YouTube Music download...",
    });
    const { jobId } = await youtubeDownloadService.startAlbumDownload(
        browseId,
        undefined,
        undefined,
        albumMbid,
    );
    await save({
        youtubeAlbumJobId: jobId,
        statusText: "Downloading from YouTube Music...",
    });
    return { jobId, browseId };
}

async function recordCancellation(save: SaveAlbumAttempt): Promise<never> {
    await save(
        { statusText: "Cancelled" },
        {
            status: "cancelled",
            cleared: true,
            completedAt: new Date(),
            error: null,
        },
    );
    throw new AlbumAttemptEnded();
}

function reportProgress(save: SaveAlbumAttempt) {
    let lastProgress: number | null = null;
    return async ({ status, progressPct }: YtDownloadStatusSnapshot) => {
        if (
            status === "failed" ||
            status === "cancelled" ||
            status === "completed"
        )
            return;
        if (progressPct === lastProgress) return;
        await save({ statusText: `YouTube Music ${progressPct}%` });
        lastProgress = progressPct;
    };
}

async function watchAlbum(
    save: SaveAlbumAttempt,
    receipt: YoutubeAlbumReceipt,
): Promise<YtAlbumDownloadJobStatus> {
    const observed: { latest?: YtAlbumDownloadJobStatus } = {};
    const getStatus = async (id: string) => {
        const status = await youtubeDownloadService.getAlbumDownloadJobStatus(
            id,
            receipt.browseId,
        );
        observed.latest = status;
        return status;
    };
    const outcome = await watchYouTubeDownloadJobUntilTerminal(
        receipt.jobId,
        getStatus,
        { onStatus: reportProgress(save) },
    );
    const result = observed.latest;
    if (result?.status === "cancelled") return recordCancellation(save);
    if (
        outcome !== "completed" ||
        result?.status !== "completed" ||
        !result.downloaded
    ) {
        throw new Error("YouTube Music album download failed");
    }
    return result;
}

const youtubeLibraryDownloadConfig = {
    sourceKey: "youtube",
    sourceLabel: "YouTube Music",
    searchingStatusText: "Searching YouTube Music...",
    failedError: "YouTube download failed",
    failedStatusText: "YouTube Music failed",
    findMatch: findAlbum,
    resumeMatch: resumeYoutubeAlbum,
    download: async (match, { save, albumMbid }) => {
        const receipt =
            "jobId" in match ? match : await submitAlbum(save, match.browseId, albumMbid);
        const result = await watchAlbum(save, receipt);
        if (isValidMbid(albumMbid) && result.errors.length) {
            await persistMissingAlbumTracks(albumMbid, result).catch((error) =>
                youtubeLibraryDownloadLogger.warn("Could not save missing album tracks", error),
            );
        }
        return result;
    },
    resultSummary: (_match, result) => ({
        failedTitles: result.errors.map(({ title }) => title.trim()).filter(Boolean),
        statusText: `YouTube Music ✓ ${result.downloaded}/${result.totalTracks} tracks`,
        metadata: {
            youtubeAlbumJobId: result.jobId,
            youtubeResult: {
                downloaded: result.downloaded,
                failed: result.failed,
                totalTracks: result.totalTracks,
            },
        },
    }),
    readDownloadedCount: (result) => result.downloaded,
    fallbackPeer: {
        sourceKey: "tidal",
        run: async (jobId, artistName, albumTitle, userId, options) => {
            const { processTidalDownload } =
                await import("./tidalLibraryDownload");
            await processTidalDownload(
                jobId,
                artistName,
                albumTitle,
                userId,
                options,
            );
        },
    },
    logFallbackSelection: false,
    scanSource: "youtube-download",
} satisfies LibraryDownloadProcessorConfig<
    AlbumMatch,
    YtAlbumDownloadJobStatus
>;

/** Process a library album through public YouTube Music search and download. */
export async function processYoutubeDownload(
    jobId: string,
    artistName: string,
    albumTitle: string,
    userId: string,
    options: YoutubeLibraryDownloadOptions = {},
): Promise<void> {
    await runLibraryAlbumDownload(
        youtubeLibraryDownloadConfig,
        jobId,
        artistName,
        albumTitle,
        userId,
        options,
    );
}
