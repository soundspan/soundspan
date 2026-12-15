import type { SearchTrackResult, TrackMatch } from "../soulseek";
import { mapWithConcurrency, validateTrackBatch } from "../trackBatch";
import {
    albumFolderKey,
    groupFolderCandidates,
    isAlbumShapedBatch,
    selectAlbumFolder,
} from "./albumCoherence";

/** Safe Activity message for an empty batch interrupted by queue pressure or a deadline. */
export const SOULSEEK_INCOMPLETE_SEARCH =
    "Soulseek search could not finish. Try again later.";

type SearchFailure = "capacity" | "timeout";

/** Track identity accepted by the Soulseek multi-track batch boundary. */
export interface AlbumBatchTrack {
    artist: string;
    title: string;
    album: string;
    year?: number;
}

/** One track and its completed Soulseek search. */
export interface AlbumBatchSearch {
    track: AlbumBatchTrack;
    result: SearchTrackResult;
    searchError?: string;
    searchFailure?: SearchFailure;
}

interface TrackDownloadResult {
    success: boolean;
    filePath?: string;
    error?: string;
}

/** Bounded decision fields emitted to logging and metrics. */
export interface AlbumFolderDecision {
    outcome: "folder_selected" | "per_track_fallback";
    username?: string;
    folderName?: string;
    coherenceScore: number;
    compositeScore: number;
    candidateCount: number;
}

/** I/O seams owned by the direct Soulseek service. */
export interface AlbumFolderDownloadDependencies {
    signal?: AbortSignal;
    downloadWithRetry: (
        track: AlbumBatchTrack,
        matches: TrackMatch[],
    ) => Promise<TrackDownloadResult>;
    recordDecision: (decision: AlbumFolderDecision) => void;
}

/** The file or failure at one input position, including repeated titles. */
export type AlbumTrackOutcome =
    | { readonly success: true; readonly file: string }
    | {
          readonly success: false;
          readonly error: string;
          readonly searchFailure?: SearchFailure;
      };

/** Acquisition consumes ordered outcomes. Album jobs and retries use the derived totals. */
export interface AlbumBatchDownloadResult {
    outcomes: readonly AlbumTrackOutcome[];
    successful: number;
    failed: number;
    files: string[];
    errors: string[];
    /** No files were obtained and at least one search could not finish. */
    incompleteSearch?: true;
}

function matchesInFolderFirst(
    matches: readonly TrackMatch[],
    selectedKey: string,
): TrackMatch[] {
    const selected = matches.find(
        (match) => albumFolderKey(match) === selectedKey,
    );
    if (!selected) return [...matches];
    return [
        selected,
        ...matches.filter(
            (match) =>
                match !== selected && albumFolderKey(match) !== selectedKey,
        ),
    ];
}

function failedTrack(
    track: AlbumBatchTrack,
    reason: string,
    searchFailure?: SearchFailure,
): AlbumTrackOutcome {
    return {
        success: false,
        error: `${track.artist} - ${track.title}: ${reason}`,
        ...(searchFailure && { searchFailure }),
    };
}

async function downloadSearch(
    { track, result, searchError, searchFailure }: AlbumBatchSearch,
    matches: TrackMatch[],
    dependencies: AlbumFolderDownloadDependencies,
): Promise<AlbumTrackOutcome> {
    if (searchError) return failedTrack(track, searchError, searchFailure);
    if (!result.found || matches.length === 0) {
        return failedTrack(track, "No match found on Soulseek");
    }
    try {
        const download = await dependencies.downloadWithRetry(track, matches);
        if (download.success && download.filePath) {
            return { success: true, file: download.filePath };
        }
        return failedTrack(track, download.error || "Unknown error");
    } catch {
        return failedTrack(track, "Soulseek download failed");
    }
}

function summarizeDownloads(
    outcomes: readonly AlbumTrackOutcome[],
): AlbumBatchDownloadResult {
    const files: string[] = [];
    const errors: string[] = [];
    let interrupted = false;
    for (const outcome of outcomes) {
        if (outcome.success) files.push(outcome.file);
        else {
            errors.push(outcome.error);
            if (outcome.searchFailure) interrupted = true;
        }
    }
    return {
        outcomes,
        successful: files.length,
        failed: errors.length,
        files,
        errors,
        ...(interrupted && files.length === 0 && { incompleteSearch: true }),
    };
}

async function runDownloads(
    searches: readonly AlbumBatchSearch[],
    concurrency: number,
    selectedKey: string | null,
    dependencies: AlbumFolderDownloadDependencies,
): Promise<AlbumBatchDownloadResult> {
    const outcomes = await mapWithConcurrency(
        searches,
        concurrency,
        (search) => {
            const matches = selectedKey
                ? matchesInFolderFirst(search.result.allMatches, selectedKey)
                : search.result.allMatches;
            return downloadSearch(search, matches, dependencies);
        },
        { signal: dependencies.signal },
    );
    return summarizeDownloads(outcomes);
}

function decideFolder(
    searches: readonly AlbumBatchSearch[],
): ReturnType<typeof selectAlbumFolder> {
    const candidates = groupFolderCandidates(
        searches.flatMap((search, searchIndex) =>
            search.result.allMatches.map((match) => ({
                ...match,
                searchIndex,
            })),
        ),
    );
    const first = searches[0].track;
    return selectAlbumFolder(candidates, {
        artist: first.artist,
        album: first.album,
        year: first.year,
        requestedSearchCount: searches.length,
    });
}

/** Select a coherent album folder when possible, then run bounded downloads. */
export async function downloadAlbumBatch(
    searches: readonly AlbumBatchSearch[],
    concurrency: number,
    dependencies: AlbumFolderDownloadDependencies,
): Promise<AlbumBatchDownloadResult> {
    validateTrackBatch(searches, concurrency);
    dependencies.signal?.throwIfAborted();
    if (!isAlbumShapedBatch(searches.map(({ track }) => track))) {
        return runDownloads(searches, concurrency, null, dependencies);
    }
    const decision = decideFolder(searches);
    const selected = decision.selected;
    const scored = selected ?? decision.best;
    dependencies.recordDecision({
        outcome: selected ? "folder_selected" : "per_track_fallback",
        username: selected?.username,
        folderName: selected?.folderName,
        coherenceScore: scored?.coherenceScore ?? 0,
        compositeScore: scored?.compositeScore ?? 0,
        candidateCount: decision.candidateCount,
    });
    return runDownloads(
        searches,
        concurrency,
        selected?.key ?? null,
        dependencies,
    );
}
