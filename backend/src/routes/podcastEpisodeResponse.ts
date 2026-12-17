import { PodcastMediaError } from "../services/podcastErrors";
import type { Readable } from "node:stream";
import type { Response } from "express";
import { config } from "../config";
import { classifyPodcastEnclosureMimeType } from "../services/podcastEnclosurePolicy";
import type { EpisodeRange } from "../services/podcastMedia";
import { closeStream } from "../services/remoteProviders/response";
import { terminateCommittedStream } from "../services/remoteProviders/streamResponse";
import { logger } from "../utils/logger";
import { sendInternalRouteError } from "../utils/routeErrorResponse";

const log = logger.child("PodcastPlayback");

interface EpisodeBody {
    data: Readable;
    source: "rss" | "cache";
    mimeType: string | null;
    length?: number | string;
    range?: EpisodeRange & { contentRange?: string };
}

function playbackType(value: string | null) {
    const fallback = "audio/mpeg";
    if (!value || /[\r\n]/.test(value)) return fallback;
    const media = classifyPodcastEnclosureMimeType(value);
    if (media.kind === "video") return media.mimeType;
    if (media.kind === "audio" && /^audio\/[a-z0-9.+_-]+$/.test(media.mimeType))
        return media.mimeType;
    return fallback;
}

function writeMediaHeaders(res: Response, body: EpisodeBody) {
    const { range, length } = body;
    const headers = {
        "Content-Type": playbackType(body.mimeType),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
    };
    if (range) {
        const { start, end, size } = range;
        res.writeHead(206, {
            ...headers,
            "Content-Length": end - start + 1,
            "Content-Range":
                range.contentRange ?? `bytes ${start}-${end}/${size}`,
        });
        return;
    }
    res.writeHead(
        200,
        length ? { ...headers, "Content-Length": length } : headers,
    );
}

function attachMedia(res: Response, body: EpisodeBody) {
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        res.off("close", stop);
        res.off("finish", stop);
        res.off("error", stop);
        closeStream(body);
    };
    const fail = () => {
        if (stopped) return;
        stop();
        if (res.destroyed || res.writableEnded) return;
        log.warn("Episode delivery failed", { source: body.source });
        if (res.headersSent || body.source === "rss")
            return terminateCommittedStream(res);
        sendInternalRouteError(res, "Failed to stream episode");
    };
    res.on("close", stop);
    res.on("finish", stop);
    res.on("error", stop);
    body.data.on("error", fail);
    body.data.on("close", () => {
        if (!body.data.readableEnded) fail();
    });
    return stop;
}

/** Transfer the opened episode to the listener. Close it on any interrupted handoff. */
export function sendEpisode(
    res: Response,
    body: EpisodeBody,
    signal: AbortSignal,
) {
    if (signal.aborted || res.destroyed || res.writableEnded) {
        closeStream(body);
        return;
    }
    if (body.data.destroyed)
        throw new PodcastMediaError("Episode stream ended before playback");
    const stop = attachMedia(res, body);
    try {
        if (config.podcastDebug)
            log.debug("Starting episode delivery", {
                source: body.source,
                ranged: !!body.range,
            });
        writeMediaHeaders(res, body);
        body.data.pipe(res);
    } catch (error) {
        stop();
        throw error;
    }
}
