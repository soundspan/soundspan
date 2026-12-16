import { isApiRecord } from "./responseFields";

function invalid(): never {
    throw new Error("Invalid audio quality response");
}

function label(value: unknown) {
    if (typeof value !== "string") invalid();
    return value;
}

function measure(value: unknown) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
        invalid();
    return value;
}

function nullable(value: unknown) {
    return value === null ? null : measure(value);
}

/** Keep player fields only for the requested YouTube Music video. */
export function readYouTubeQuality(input: unknown, videoId: string) {
    if (!isApiRecord(input) || input.videoId !== videoId) invalid();
    return {
        videoId,
        abr: measure(input.abr),
        acodec: label(input.acodec),
        duration: measure(input.duration),
        content_type: label(input.content_type),
    };
}

/** Validate stream identity and preserve absent or unknown TIDAL measurements. */
export function readTidalQuality(input: unknown, trackId: number) {
    if (!isApiRecord(input) || input.trackId !== trackId) invalid();
    const { bit_depth, sample_rate } = input;
    return {
        trackId,
        quality: label(input.quality),
        acodec: label(input.acodec),
        content_type: label(input.content_type),
        ...(bit_depth === undefined ? {} : { bit_depth: nullable(bit_depth) }),
        ...(sample_rate === undefined
            ? {}
            : { sample_rate: nullable(sample_rate) }),
    };
}

/** Local and federated audio probes can omit measurements by returning null. */
export function readLocalQuality(input: unknown) {
    if (!isApiRecord(input)) invalid();
    const { lossless } = input;
    if (lossless !== null && typeof lossless !== "boolean") invalid();
    return {
        codec: input.codec === null ? null : label(input.codec),
        bitrate: nullable(input.bitrate),
        sampleRate: nullable(input.sampleRate),
        bitDepth: nullable(input.bitDepth),
        channels: nullable(input.channels),
        lossless,
    };
}
