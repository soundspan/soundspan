import { validateHeaderValue } from "node:http";
import type { Response } from "express";
import { logger } from "../../utils/logger";
import { sendRouteError } from "../../utils/routeErrorResponse";
import type { RemoteProviderStreamResponse } from "./adapters";
import { closeStream } from "./response";
import type { StreamingProvider } from "./types";

const streamLog = logger.child("ProviderAudio");
const FORWARDED_STREAM_HEADERS = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
] as const;

/** Set the selected media headers only after validating the entire set. */
export function prepareAudio(
    res: Response,
    response: RemoteProviderStreamResponse,
    provider: StreamingProvider,
): void {
    if (response.status !== 200 && response.status !== 206)
        throw new Error("Invalid audio status");
    if (provider === "ytmusic")
        checkYoutubeType(response.headers["content-type"]);
    const headers = new Map<string, string>();
    for (const name of FORWARDED_STREAM_HEADERS) {
        const value = response.headers[name];
        if (typeof value !== "string" && typeof value !== "number") continue;
        const text = String(value);
        validateHeaderValue(name, text);
        headers.set(name, text);
    }
    res.status(response.status);
    for (const name of FORWARDED_STREAM_HEADERS) {
        const value = headers.get(name);
        if (value !== undefined) res.setHeader(name, value);
    }
}

/** Terminates a stream whose HTTP headers were already committed. */
export function terminateCommittedStream(res: Response): void {
    if (res.destroyed || res.writableEnded) return;
    if (typeof res.destroy === "function") {
        res.destroy();
        return;
    }
    res.end();
}

// Release media headers if audio delivery fails before the first byte.
function audioFailure(res: Response, message: string) {
    streamLog.warn("Upstream audio failed");
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return terminateCommittedStream(res);
    for (const name of FORWARDED_STREAM_HEADERS) res.removeHeader(name);
    sendRouteError(res, 502, message);
}

function checkYoutubeType(value: unknown) {
    if (typeof value === "string") {
        const media = value.split(";", 1)[0].trim().toLowerCase();
        if (
            [
                "audio/mp4",
                "audio/webm",
                "application/octet-stream",
                "multipart/byteranges",
            ].includes(media)
        )
            return;
    }
    throw new Error("Unexpected YouTube stream type");
}

/** Forward a YouTube Music file response. Own the readable after handoff. */
export function forwardYoutubeAudio(
    res: Response,
    stream: RemoteProviderStreamResponse,
    failureMessage: string,
) {
    let finished = false;
    const stop = () => {
        if (finished) return;
        finished = true;
        res.off("close", stop);
        res.off("error", stop);
        res.off("finish", stop);
        closeStream(stream);
    };
    const failed = () => {
        if (finished) return;
        stop();
        audioFailure(res, failureMessage);
    };
    try {
        if (stream.data.destroyed) return failed();
        prepareAudio(res, stream, "ytmusic");
        stream.data.on("error", failed);
        stream.data.on("close", () => {
            if (!stream.data.readableEnded) failed();
        });
        res.on("finish", stop);
        res.on("close", stop);
        res.on("error", stop);
        stream.data.pipe(res);
    } catch {
        failed();
    }
}
