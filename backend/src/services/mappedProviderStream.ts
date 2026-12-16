import { validateHeaderValue } from "node:http";
import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { PeerPlaybackFallback } from "./peerPlaybackFallback";
import { bindStreamAbort } from "../utils/streamAbort";
import { closeStream } from "./remoteProviders/response";
import {
    remoteProviderAdapters,
    type RemoteProviderStreamResponse,
} from "./remoteProviders/adapters";
import { toMappingProvider } from "./remoteProviders/types";

const FORWARDED_STREAM_HEADERS = [
    "content-type",
    "content-length",
    "content-range",
    "accept-ranges",
] as const;

/** Observable response state after a mapped provider attempt. */
export interface MappedProviderResponseState {
    headersSent: boolean;
    destroyed: boolean;
    writableEnded: boolean;
}

/** Result of one mapped provider stream attempt. */
export type MappedProviderStreamResult =
    | { status: "served" }
    | { status: "unavailable" }
    | {
          status: "failed";
          failure: unknown;
          responseState: MappedProviderResponseState;
      };

/** Reports whether a response can still accept a fallback or error body. */
export function mappedProviderResponseState(
    res: Response,
): MappedProviderResponseState {
    return {
        headersSent: res.headersSent,
        destroyed: res.destroyed,
        writableEnded: res.writableEnded,
    };
}

/** Returns whether no further response write is safe. */
export function isMappedProviderResponseUnusable(
    state: MappedProviderResponseState,
): boolean {
    return state.headersSent || state.destroyed || state.writableEnded;
}

interface MappedStreamInput {
    req: Request;
    res: Response;
    userId: string;
    quality: string;
    fallback: PeerPlaybackFallback;
}

function openMappedStream(input: MappedStreamInput, signal: AbortSignal) {
    const { fallback, req } = input;
    if (fallback.source === "library") return null;
    const adapter = remoteProviderAdapters[toMappingProvider(fallback.source)];
    return adapter.streamTrack({
        userId: input.userId,
        quality: input.quality,
        range:
            typeof req.headers.range === "string"
                ? req.headers.range
                : undefined,
        signal,
        ...(fallback.source === "tidal"
            ? { tidalTrackId: fallback.tidalTrackId }
            : { youtubeVideoId: fallback.youtubeVideoId }),
    });
}

// Check the full bounded selection before updating the response. A different
// provider can still be tried if the sidecar returns malformed headers.
function prepareAudio(
    res: Response,
    response: RemoteProviderStreamResponse,
): void {
    if (response.status !== 200 && response.status !== 206)
        throw new Error("Invalid audio status");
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

function failedStream(
    { req, res }: MappedStreamInput,
    signal: AbortSignal,
): MappedProviderStreamResult {
    if (req.aborted || signal.aborted) terminateCommittedStream(res);
    return {
        status: "failed",
        failure: new Error("Mapped provider stream failed"),
        responseState: mappedProviderResponseState(res),
    };
}

/** Proxy a mapped replacement while the listener and the client are both present. */
export async function serveMappedProviderStream(
    input: MappedStreamInput,
): Promise<MappedProviderStreamResult> {
    const { req, res } = input;
    const { signal, dispose } = bindStreamAbort(req, res);
    let handedOff = false;
    const closed = () =>
        signal.aborted ||
        req.aborted ||
        isMappedProviderResponseUnusable(mappedProviderResponseState(res));
    let response: RemoteProviderStreamResponse | null = null;
    try {
        if (closed()) return failedStream(input, signal);
        response = await openMappedStream(input, signal);
        if (closed()) {
            if (response) closeStream(response);
            return failedStream(input, signal);
        }
        if (!response) return { status: "unavailable" };
        prepareAudio(res, response);
        dispose();
        handedOff = true;
        await pipeline(response.data, res);
        return { status: "served" };
    } catch {
        if (response) closeStream(response);
        return failedStream(input, signal);
    } finally {
        if (!handedOff) dispose();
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
