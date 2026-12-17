import type { DownloadJob, Prisma } from "@prisma/client";
import { logger as rootLogger } from "../utils/logger";
import { prisma } from "../utils/db";
import { getSystemSettings } from "../utils/systemSettings";
import {
    type DownloadSource,
    type DownloadSourceAvailability,
    type DownloadSourceResolution,
    probeDownloadSourceAvailability,
    resolveDownloadSource,
} from "./downloadSourcePolicy";
import { simpleDownloadManager } from "./simpleDownloadManager";
import { resetExpiredTidalSubmission } from "./download/albumAttempt";
import { processTidalDownload } from "./tidalLibraryDownload";
import {
    awaitingAlbumReceipt,
    submittedAlbumSource,
} from "./download/albumSubmission";
import { processYoutubeDownload } from "./youtubeLibraryDownload";
import { processSoulseekDownload } from "./soulseekLibraryDownload";
import { parseArtistAlbumSubject } from "../utils/downloadSubject";
import { asPlainObject } from "../utils/plainObject";
import { updateActiveDownload } from "./downloadJobStatus";

const logger = rootLogger.child("DownloadDispatcher");

/** Parameters required to dispatch one existing album download job. */
export interface AlbumDownloadDispatchParams {
    jobId: string;
    type: string;
    mbid: string;
    subject: string;
    artistName?: string;
    artistMbid?: string;
    albumTitle?: string;
}

interface AlbumNames {
    artist: string;
    album: string;
}

type ProviderDownloadProcessor = (
    jobId: string,
    artistName: string,
    albumTitle: string,
    userId: string,
    options?: { fallbackSource?: DownloadSource },
) => Promise<void>;

type FailedDownloadSourceResolution = Extract<
    DownloadSourceResolution,
    { kind: "fail" }
> & { source: DownloadSource };

/** Resolved album-download routing snapshot used by queue workers. */
export type AlbumDownloadRouting =
    | {
          kind: "fail";
          job: DownloadJob;
          resolution: FailedDownloadSourceResolution;
      }
    | {
          kind: "dispatch";
          source: DownloadSource;
          fallbackSource?: DownloadSource;
          availability: DownloadSourceAvailability | null;
          job: DownloadJob;
          names: AlbumNames;
          userId: string;
      };

function parseAlbumNames({
    subject,
    artistName,
    albumTitle,
}: Pick<
    AlbumDownloadDispatchParams,
    "subject" | "artistName" | "albumTitle"
>): AlbumNames {
    if (artistName && albumTitle) {
        return { artist: artistName, album: albumTitle };
    }
    return parseArtistAlbumSubject(subject);
}

async function failJobWithoutDispatch(
    job: DownloadJob,
    resolution: FailedDownloadSourceResolution,
): Promise<void> {
    const { source, error, statusText } = resolution;
    const now = new Date();
    const changed = await updateActiveDownload(
        job,
        {
            status: "failed",
            error,
            completedAt: now,
            metadata: {
                ...asPlainObject(job.metadata),
                currentSource: source,
                statusText,
                failedAt: now.toISOString(),
            } as Prisma.InputJsonObject,
        },
        job.metadata,
    );
    if (changed)
        logger.error("Album source unavailable", { source, jobId: job.id });
}

async function dispatchProviderSource(
    processor: ProviderDownloadProcessor,
    fallbackSource: DownloadSource | undefined,
    params: AlbumDownloadDispatchParams,
    names: AlbumNames,
    userId: string,
): Promise<void> {
    if (fallbackSource) {
        await processor(params.jobId, names.artist, names.album, userId, {
            fallbackSource,
        });
        return;
    }
    await processor(params.jobId, names.artist, names.album, userId);
}

async function dispatchResolvedSource(
    source: DownloadSource,
    fallbackSource: DownloadSource | undefined,
    params: AlbumDownloadDispatchParams,
    names: AlbumNames,
    userId: string,
): Promise<void> {
    if (source === "tidal" || source === "youtube") {
        const processor =
            source === "tidal" ? processTidalDownload : processYoutubeDownload;
        return dispatchProviderSource(
            processor,
            fallbackSource,
            params,
            names,
            userId,
        );
    }
    if (source === "soulseek") {
        await processSoulseekDownload(
            params.jobId,
            names.artist,
            names.album,
            userId,
        );
        return;
    }

    return dispatchManagerAlbum(params, names, userId);
}

async function dispatchManagerAlbum(
    params: AlbumDownloadDispatchParams,
    names: AlbumNames,
    userId: string,
) {
    const managerParams = [
        params.jobId,
        names.artist,
        names.album,
        params.mbid,
        userId,
    ] as const;
    const result = params.artistMbid
        ? await simpleDownloadManager.startDownload(
              ...managerParams,
              false,
              params.artistMbid,
          )
        : await simpleDownloadManager.startDownload(...managerParams);
    if (!result.success) {
        logger.error("Lidarr download start failed", { jobId: params.jobId });
    }
}

function resolveRuntimeFallback(
    configuredSource: DownloadSource,
    dispatchedSource: DownloadSource,
    fallback: string | null | undefined,
    availability: DownloadSourceAvailability,
): DownloadSource | undefined {
    if (configuredSource !== dispatchedSource) return undefined;
    const resolution = resolveDownloadSource({
        configuredSource,
        fallback,
        availability: { ...availability, [configuredSource]: false },
    });
    if (resolution.kind === "fail" || resolution.source === dispatchedSource) {
        return undefined;
    }
    return resolution.source;
}

/** Resume submitted work or resolve one new source from a single settings snapshot. */
export async function resolveAlbumDownloadRouting(
    params: AlbumDownloadDispatchParams,
): Promise<AlbumDownloadRouting | null> {
    const job = await prisma.downloadJob.findUnique({
        where: { id: params.jobId },
    });
    if (!job) {
        logger.error(`Job ${params.jobId} not found`);
        return null;
    }
    if (params.type !== "album") return null;

    const names = parseAlbumNames(params);
    logger.debug(`Parsed: Artist="${names.artist}", Album="${names.album}"`);

    const submitted =
        job.status === "processing" ? submittedAlbumSource(job.metadata) : null;
    if (
        submitted === "youtube" ||
        (submitted === "tidal" &&
            awaitingAlbumReceipt(job.metadata, Date.now()))
    ) {
        return {
            kind: "dispatch",
            source: submitted,
            availability: null,
            job,
            names,
            userId: job.userId,
        };
    }
    return routeNewAlbum(job, names);
}

async function routeNewAlbum(
    job: DownloadJob,
    names: AlbumNames,
): Promise<AlbumDownloadRouting> {
    const settings = await getSystemSettings();
    const configuredSource = (settings?.downloadSource ||
        "soulseek") as DownloadSource;
    const availability = await probeDownloadSourceAvailability();
    const resolution = resolveDownloadSource({
        configuredSource,
        fallback: settings?.primaryFailureFallback,
        availability,
    });
    if (resolution.kind === "fail") {
        return {
            kind: "fail",
            job,
            resolution: { ...resolution, source: configuredSource },
        };
    }

    logger.debug(
        `Download source: configured=${configuredSource}, effective=${resolution.source}`,
    );
    return {
        kind: "dispatch",
        source: resolution.source,
        fallbackSource: resolveRuntimeFallback(
            configuredSource,
            resolution.source,
            settings?.primaryFailureFallback,
            availability,
        ),
        availability,
        job,
        names,
        userId: job.userId,
    };
}

/**
 * Dispatch a previously resolved routing snapshot without probing settings or
 * availability again. Configuration changes after resolution affect later jobs.
 */
export async function dispatchResolvedAlbumDownload(
    routing: AlbumDownloadRouting | null,
    params: AlbumDownloadDispatchParams,
): Promise<void> {
    if (!routing) return;
    if (routing.kind === "fail") {
        await failJobWithoutDispatch(routing.job, routing.resolution);
        return;
    }

    const { job, source } = routing;
    if (
        source !== "tidal" &&
        job.status === "processing" &&
        submittedAlbumSource(job.metadata) === "tidal" &&
        !(await resetExpiredTidalSubmission(job))
    ) {
        logger.debug("Expired TIDAL reset raced a job transition", {
            jobId: job.id,
        });
        return;
    }

    await dispatchResolvedSource(
        routing.source,
        routing.fallbackSource,
        params,
        routing.names,
        routing.userId,
    );
}

/**
 * Dispatch an existing album download job through the configured source and
 * fallback policy. Missing jobs and non-album types are left undispatched.
 */
export async function dispatchAlbumDownload(
    params: AlbumDownloadDispatchParams,
): Promise<void> {
    const routing = await resolveAlbumDownloadRouting(params);
    await dispatchResolvedAlbumDownload(routing, params);
}
