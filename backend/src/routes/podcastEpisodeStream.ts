import { podcastError } from "../services/podcastErrors";
import type { Request, Response } from "express";
import fs from "fs";
import axios from "axios";
import { z } from "zod";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { parseRangeHeader } from "../utils/rangeParser";
import { bindStreamAbort } from "../utils/streamAbort";
import {
    sendRouteError,
    sendInternalRouteError,
} from "../utils/routeErrorResponse";
import { terminateCommittedStream } from "../services/remoteProviders/streamResponse";
import {
    episodeLength,
    openEpisodeMedia,
    PodcastMediaBlockedError,
    UnsatisfiedEpisodeRange,
    probeEpisodeLength,
    type EpisodeRange,
} from "../services/podcastMedia";
import { subscribedEpisode } from "../services/podcastListenerState";
import { sendEpisode } from "./podcastEpisodeResponse";

const log = logger.child("PodcastEpisode");
type EpisodeRequest = Request<{ podcastId: string; episodeId: string }>;
const media = z.object({
    id: z.string().min(1),
    audioUrl: z.string().min(1),
    fileSize: z.int().nullable(),
    mimeType: z.string().nullable(),
});
type Episode = z.infer<typeof media>;

/** An episode that the listener may play. */
export interface PlayableEpisode {
    episode: Episode;
    userId: string;
    /** Extra response headers, such as an attachment name. */
    headers?: Record<string, string>;
}

/** Protocol-specific answers for a delivery that ends before the first byte. */
export interface EpisodeFailures {
    missing(): void;
    blocked(): void;
    failed(): void;
}

/** Answer for a range beyond the cached file: its last bytes, or a 416. */
type CachedOverrun = "tail" | "reject";

/** What to deliver, how to answer failures, and which IDs to log. */
export interface EpisodeDelivery {
    cachedOverrun: CachedOverrun;
    load(): Promise<PlayableEpisode | null>;
    failures: EpisodeFailures;
    logContext: Record<string, string>;
}

interface Playback extends PlayableEpisode {
    cachedOverrun: CachedOverrun;
    range?: string;
    signal: AbortSignal;
    res: Response;
    onFailure: () => void;
}

/** Columns that a delivery needs. */
export const playableEpisodeSelect = {
    id: true,
    audioUrl: true,
    fileSize: true,
    mimeType: true,
} as const;

/** Validate the stored media fields before delivery uses them. */
export function parsePlayableEpisode(row: unknown): Episode {
    return media.parse(row);
}

/** Check local cache status only for an episode in the current listener's subscription. */
export async function episodeCacheStatus(req: EpisodeRequest, res: Response) {
    res.set({ "Cache-Control": "private, no-store" });
    try {
        const access = subscribedEpisode(req.user?.id, req.params);
        if (!access) return sendRouteError(res, 404, "Episode not found");
        const { where } = access;
        const row = await prisma.podcastEpisode.findUnique({
            where,
            select: { id: true },
        });
        if (row?.id !== where.id)
            return sendRouteError(res, 404, "Episode not found");
        const { getCachedFilePath, isDownloading, getDownloadProgress } =
            await import("../services/podcastDownload");
        const cached = !!(await getCachedFilePath(row.id));
        return res.json({
            episodeId: row.id,
            cached,
            downloading: isDownloading(row.id),
            downloadProgress: getDownloadProgress(row.id)?.progress ?? null,
            path: cached,
        });
    } catch {
        log.error("Episode cache status failed");
        return sendInternalRouteError(res, "Failed to check cache status");
    }
}

function cacheRange(
    header: string | undefined,
    size: number,
    overrun: CachedOverrun,
): EpisodeRange | undefined {
    if (!header) return;
    const parsed = parseRangeHeader(header, size);
    if (!parsed.ok) {
        if (overrun === "reject") throw new UnsatisfiedEpisodeRange(size);
        // Keep the player's tail-window fallback when seeking beyond the cached file.
        return { start: Math.max(0, size - 1024 * 1024), end: size - 1, size };
    }
    return { start: parsed.start, end: parsed.end, size };
}

async function readCachedFile(
    path: string,
    { range: header, signal, cachedOverrun }: Playback,
) {
    try {
        const size = episodeLength((await fs.promises.stat(path)).size);
        if (!size || signal.aborted) return;
        const range = cacheRange(header, size, cachedOverrun);
        const data = range
            ? fs.createReadStream(path, { start: range.start, end: range.end })
            : fs.createReadStream(path);
        return { data, range, length: size };
    } catch (error) {
        if (error instanceof UnsatisfiedEpisodeRange) throw error;
        log.warn("Episode cache unavailable");
        return;
    }
}

async function serveCache(play: Playback) {
    const { episode, userId, res, signal, headers, onFailure } = play;
    const cache = await import("../services/podcastDownload");
    signal.throwIfAborted();
    const path = await cache.getCachedFilePath(episode.id);
    signal.throwIfAborted();
    const cached = path ? await readCachedFile(path, play) : undefined;
    if (cached) {
        sendEpisode(
            res,
            {
                ...cached,
                mimeType: episode.mimeType,
                source: "cache",
                headers,
                onFailure,
            },
            signal,
        );
        return true;
    }
    signal.throwIfAborted();
    if (
        !cache.isDownloading(episode.id) &&
        !cache.downloadInBackground(episode.id, episode.audioUrl, userId)
    ) {
        log.debug("Episode cache request declined");
    }
    return false;
}

function beyondLength(header: string, size: number) {
    const match = /^bytes=(\d+)-(\d*)$/i.exec(header);
    if (!match) return;
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : undefined;
    if (!Number.isSafeInteger(start) || start < size) return;
    if (end !== undefined && (!Number.isSafeInteger(end) || end < start))
        return;
    return { start, end, size };
}

function remoteRange(
    header: string,
    size: number | undefined,
    stored: boolean,
) {
    const suffix = /^bytes=-(\d+)$/i.exec(header);
    const length = episodeLength(suffix?.[1]);
    if (length) return { suffix: `bytes=-${length}`, length };
    if (!size) return;
    const parsed = parseRangeHeader(header, size);
    if (parsed.ok) return { start: parsed.start, end: parsed.end, size };
    const extended = stored && beyondLength(header, size);
    if (extended) return extended;
    throw new UnsatisfiedEpisodeRange(size);
}

async function serveRemote(play: Playback) {
    const { res, episode, signal, range, headers, onFailure } = play;
    const { id, audioUrl, mimeType } = episode;
    const size =
        episodeLength(episode.fileSize) ??
        (await probeEpisodeLength(id, audioUrl, signal));
    signal.throwIfAborted();
    const window = range
        ? remoteRange(range, size, episode.fileSize !== null)
        : undefined;
    const { response, requested } = await openEpisodeMedia(
        audioUrl,
        signal,
        window,
    );
    const length =
        episodeLength(response.headers["content-length"]) ?? requested?.size;
    sendEpisode(
        res,
        {
            data: response.data,
            mimeType,
            source: "rss",
            range: response.status === 206 ? requested : undefined,
            length: length ? String(length) : undefined,
            headers,
            onFailure,
        },
        signal,
    );
}

async function startPlayback(
    req: Request,
    res: Response,
    signal: AbortSignal,
    { load, failures, cachedOverrun }: EpisodeDelivery,
) {
    const playable = await load();
    signal.throwIfAborted();
    if (!playable) return failures.missing();
    const play = {
        ...playable,
        cachedOverrun,
        range: req.headers.range,
        signal,
        res,
        onFailure: failures.failed,
    };
    if (await serveCache(play)) return;
    await serveRemote(play);
}

function answerFailure(
    error: unknown,
    res: Response,
    { failures, logContext }: EpisodeDelivery,
) {
    if (error instanceof UnsatisfiedEpisodeRange) {
        res.status(416);
        if (error.size) res.set({ "Content-Range": `bytes */${error.size}` });
        res.end();
        return;
    }
    if (error instanceof PodcastMediaBlockedError) return failures.blocked();
    log.error("Episode stream failed", {
        error: podcastError(error),
        ...logContext,
    });
    failures.failed();
}

/** Deliver media with one cancellation scope for lookup, cache, HEAD and playback. */
export async function deliverEpisode(
    req: Request,
    res: Response,
    delivery: EpisodeDelivery,
) {
    if (req.aborted || res.destroyed || res.writableEnded) return;
    const { signal, dispose } = bindStreamAbort(req, res);
    try {
        res.set({ "Cache-Control": "private, no-store" });
        await startPlayback(req, res, signal, delivery);
    } catch (error) {
        if (
            signal.aborted ||
            axios.isCancel(error) ||
            res.destroyed ||
            res.writableEnded
        )
            return;
        if (res.headersSent) return terminateCommittedStream(res);
        answerFailure(error, res, delivery);
    } finally {
        dispose();
    }
}

async function loadSubscribedEpisode(
    req: EpisodeRequest,
): Promise<PlayableEpisode | null> {
    const access = subscribedEpisode(req.user?.id, req.params);
    if (!access) return null;
    const { where, userId } = access;
    const row = await prisma.podcastEpisode.findUnique({
        where,
        select: playableEpisodeSelect,
    });
    if (row?.id !== where.id) return null;
    return { episode: parsePlayableEpisode(row), userId };
}

/** Stream one episode of a podcast that the listener subscribes to. */
export async function streamEpisode(req: EpisodeRequest, res: Response) {
    const { podcastId, episodeId } = req.params;
    await deliverEpisode(req, res, {
        load: () => loadSubscribedEpisode(req),
        cachedOverrun: "tail",
        logContext: { podcastId, episodeId },
        failures: {
            missing: () => void sendRouteError(res, 404, "Episode not found"),
            blocked: () =>
                void sendRouteError(
                    res,
                    502,
                    "Upstream audio source not allowed",
                ),
            failed: () =>
                void sendInternalRouteError(res, "Failed to stream episode"),
        },
    });
}
