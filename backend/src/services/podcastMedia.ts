import { PodcastMediaError } from "./podcastErrors";
import type { Readable } from "node:stream";
import axios, { type AxiosResponse } from "axios";
import { BRAND_USER_AGENT } from "../config/brand";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import {
    resolveSafeOutboundRedirectTarget,
    resolveSafeOutboundUrl,
} from "./outboundUrlSafety";
import { closeStream } from "./remoteProviders/response";

const MAX_REDIRECTS = 5;
const MAX_STORED_BYTES = 2_147_483_647; // PodcastEpisode.fileSize is a Prisma Int.
const log = logger.child("PodcastMedia");

/** The requested media address or one of its redirects failed the outbound policy. */
export class PodcastMediaBlockedError extends PodcastMediaError {
    constructor() {
        super("Upstream audio source not allowed");
        this.name = "PodcastMediaBlockedError";
    }
}

/** A validated range with inclusive offsets and a known media length. */
export interface EpisodeRange {
    start: number;
    end: number;
    size: number;
}

/** Accept only positive, safely representable byte counts for podcast media. */
export function episodeLength(value: unknown): number | undefined {
    if (typeof value === "string" && !/^\d+$/.test(value)) return undefined;
    const length = typeof value === "string" ? Number(value) : value;
    return typeof length === "number" &&
        Number.isSafeInteger(length) &&
        length > 0
        ? length
        : undefined;
}

async function mediaTarget(url: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const target = await resolveSafeOutboundUrl(url);
    signal.throwIfAborted();
    if (!target) throw new PodcastMediaBlockedError();
    return target;
}

/** Probe an unknown media size once. A failed probe still allows full playback. */
export async function probeEpisodeLength(
    id: string,
    url: string,
    signal: AbortSignal,
) {
    const target = await mediaTarget(url, signal);
    let length: number | undefined;
    try {
        const response = await axios.head(target, {
            maxRedirects: 0,
            timeout: 30000,
            signal,
        });
        signal.throwIfAborted();
        length = episodeLength(response.headers["content-length"]);
        if (length && length <= MAX_STORED_BYTES) {
            await prisma.podcastEpisode.update({
                where: { id },
                data: { fileSize: length },
            });
        }
    } catch {
        signal.throwIfAborted();
        log.warn("Could not read or save the episode size");
    }
    return length;
}

function releaseRejectedMedia(error: unknown) {
    if (!error || typeof error !== "object" || !("response" in error)) return;
    const response = error.response;
    if (!response || typeof response !== "object" || !("data" in response))
        return;
    const body = response.data;
    if (
        body &&
        typeof body === "object" &&
        "destroy" in body &&
        typeof body.destroy === "function"
    ) {
        body.destroy();
    }
}

type MediaRequest =
    | { kind: "playback"; range?: EpisodeRange }
    | { kind: "download"; range?: never };

function mediaOptions(request: MediaRequest) {
    if (request.kind === "download") {
        return {
            timeout: 600_000,
            headers: {
                "User-Agent": BRAND_USER_AGENT,
                "Accept-Encoding": "identity",
            },
            decompress: false,
        };
    }
    const { range } = request;
    return {
        timeout: range ? 30_000 : 60_000,
        headers: range
            ? { Range: `bytes=${range.start}-${range.end}` }
            : undefined,
    };
}

async function requestMedia(
    target: string,
    signal: AbortSignal,
    request: MediaRequest,
) {
    signal.throwIfAborted();
    try {
        return await axios.get<Readable>(target, {
            responseType: "stream",
            signal,
            maxRedirects: 0,
            ...mediaOptions(request),
            validateStatus: (status) =>
                status === 200 ||
                (request.range !== undefined && status === 206) ||
                (status >= 300 && status < 400),
        });
    } catch (error) {
        releaseRejectedMedia(error);
        throw error;
    }
}

async function redirectTarget(current: string, location: unknown, hop: number) {
    if (hop === MAX_REDIRECTS || typeof location !== "string" || !location)
        throw new PodcastMediaBlockedError();
    const next = await resolveSafeOutboundRedirectTarget(location, current);
    if (!next) throw new PodcastMediaBlockedError();
    return next;
}

// Some feeds omit range metadata. Never forward an explicit contradiction.
function matchesRange(
    headers: AxiosResponse<Readable>["headers"],
    range: EpisodeRange,
    allowUnknownSize = true,
) {
    const length = headers["content-length"];
    if (
        length !== undefined &&
        episodeLength(length) !== range.end - range.start + 1
    )
        return false;
    const raw = headers["content-range"];
    if (raw === undefined) return true;
    if (typeof raw !== "string") return false;
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(raw.trim());
    return (
        match !== null &&
        Number(match[1]) === range.start &&
        Number(match[2]) === range.end &&
        ((allowUnknownSize && match[3] === "*") ||
            Number(match[3]) === range.size)
    );
}

function isCompleteDownload(headers: AxiosResponse<Readable>["headers"]) {
    const coding = headers["content-encoding"];
    if (
        coding !== undefined &&
        (typeof coding !== "string" ||
            coding.trim().toLowerCase() !== "identity")
    )
        return false;
    if (headers["content-range"] === undefined) return true;
    // A 200 should have no Content-Range. Tolerate one only if it describes the entire file.
    const size = episodeLength(headers["content-length"]);
    return (
        size !== undefined &&
        matchesRange(headers, { start: 0, end: size - 1, size }, false)
    );
}

function matchesRequest(
    response: AxiosResponse<Readable>,
    request: MediaRequest,
) {
    if (response.status === 200)
        return (
            request.kind === "playback" || isCompleteDownload(response.headers)
        );
    return (
        response.status === 206 &&
        request.range !== undefined &&
        matchesRange(response.headers, request.range)
    );
}

async function followMedia(
    url: string,
    signal: AbortSignal,
    request: MediaRequest,
): Promise<AxiosResponse<Readable>> {
    let current = await mediaTarget(url, signal);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await requestMedia(current, signal, request);
        if (!signal.aborted && matchesRequest(response, request))
            return response;
        closeStream(response);
        signal.throwIfAborted();
        if (response.status < 300 || response.status >= 400)
            throw new PodcastMediaError("Inconsistent episode range");
        current = await redirectTarget(current, response.headers.location, hop);
    }
    throw new PodcastMediaBlockedError();
}

/** Open only complete, uncompressed episode responses for the file cache. */
export function openEpisodeDownload(url: string, signal: AbortSignal) {
    return followMedia(url, signal, { kind: "download" });
}

/** Fall back once when a range request fails before the response is committed. */
export async function openEpisodeMedia(
    url: string,
    signal: AbortSignal,
    range?: EpisodeRange,
) {
    try {
        return {
            response: await followMedia(url, signal, {
                kind: "playback",
                range,
            }),
            requested: range,
        };
    } catch (error) {
        if (
            !range ||
            signal.aborted ||
            axios.isCancel(error) ||
            error instanceof PodcastMediaBlockedError
        )
            throw error;
        log.debug("Retrying the episode without a byte range");
        return {
            response: await followMedia(url, signal, { kind: "playback" }),
            requested: undefined,
        };
    }
}
