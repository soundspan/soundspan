import { PodcastMediaError } from "../services/podcastErrors";
import type { Readable } from "node:stream";
import type { Response } from "express";
import { config } from "../config";
import { episodePlaybackType } from "../services/podcastEnclosurePolicy";
import type { EpisodeRange } from "../services/podcastMedia";
import { closeStream } from "../services/remoteProviders/response";
import { terminateCommittedStream } from "../services/remoteProviders/streamResponse";
import { logger } from "../utils/logger";

const log = logger.child("PodcastPlayback");

interface EpisodeBody {
    data: Readable;
    source: "rss" | "cache";
    mimeType: string | null;
    length?: number | string;
    range?: EpisodeRange & { contentRange?: string };
    /** Extra response headers, such as an attachment name. */
    headers?: Record<string, string>;
    /** Answer a failure that happens before the response headers are sent. */
    onFailure: () => void;
}

function writeMediaHeaders(res: Response, body: EpisodeBody) {
    const { range, length } = body;
    const headers = {
        ...body.headers,
        "Content-Type": episodePlaybackType(body.mimeType),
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
        body.onFailure();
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
