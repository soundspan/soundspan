import { pipeline } from "node:stream/promises";
import type { Request, Response } from "express";
import type { PeerPlaybackFallback } from "./peerPlaybackFallback";
import { bindStreamAbort } from "../utils/streamAbort";
import { closeStream } from "./remoteProviders/response";
import {
    prepareAudio,
    terminateCommittedStream,
} from "./remoteProviders/streamResponse";
import {
    remoteProviderAdapters,
    type RemoteProviderStreamResponse,
} from "./remoteProviders/adapters";
import { toMappingProvider } from "./remoteProviders/types";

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

function openMappedStream(
    input: Omit<MappedStreamInput, "fallback">,
    fallback: Exclude<PeerPlaybackFallback, { source: "library" }>,
    signal: AbortSignal,
) {
    const { req } = input;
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
    const { req, res, fallback } = input;
    const { signal, dispose } = bindStreamAbort(req, res);
    let handedOff = false;
    const closed = () =>
        signal.aborted ||
        req.aborted ||
        isMappedProviderResponseUnusable(mappedProviderResponseState(res));
    let response: RemoteProviderStreamResponse | null = null;
    try {
        if (closed()) return failedStream(input, signal);
        if (fallback.source === "library") return { status: "unavailable" };
        response = await openMappedStream(input, fallback, signal);
        if (closed()) {
            if (response) closeStream(response);
            return failedStream(input, signal);
        }
        if (!response) return { status: "unavailable" };
        prepareAudio(res, response, fallback.source);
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

/** Keep the existing library and Subsonic termination boundary. */
export { terminateCommittedStream };
