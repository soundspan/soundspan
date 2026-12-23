import { isApiRecord } from "@/lib/api/responseFields";
import {
    SKIP_REASONS,
    type ContinueItem,
    type ContinueLookup,
    type ContinueSnapshot,
} from "./continuePlan";

const MAX_ITEMS = 100;

type Check = (value: unknown) => boolean;

/** Catalog text can be empty. Identifiers cannot. */
const isString: Check = (value) => typeof value === "string";
const isId: Check = (value) => typeof value === "string" && value.length > 0;
const isNumber: Check = (value) =>
    typeof value === "number" && Number.isFinite(value);
const isBoolean: Check = (value) => typeof value === "boolean";
const isPositiveInteger: Check = (value) =>
    Number.isSafeInteger(value) && Number(value) > 0;
const isDuration: Check = (value) => isNumber(value) && Number(value) >= 0;
const isTime: Check = (value) =>
    typeof value === "string" && Number.isFinite(Date.parse(value));
const oneOf =
    (...allowed: readonly string[]): Check =>
    (value) =>
        allowed.some((item) => item === value);
const optional =
    (check: Check): Check =>
    (value) =>
        value === undefined || value === null || check(value);
const record =
    (fields: Record<string, Check>): Check =>
    (value) =>
        isApiRecord(value) &&
        Object.entries(fields).every(([name, check]) => check(value[name]));

const isStreamSource = oneOf("peer", "tidal", "youtube", "youtube-direct");
const isMediaSource: Check = (value) =>
    value === "local" || isStreamSource(value);
const providerIds = {
    tidalTrackId: optional(isPositiveInteger),
    youtubeVideoId: optional(isId),
    youtubeAudioFormat: optional(oneOf("mp4", "webm")),
};

const hasTrackFields = record({
    id: isId,
    title: isString,
    displayTitle: optional(isString),
    duration: isDuration,
    filePath: optional(isString),
    loudnessLufs: optional(isNumber),
    truePeakDb: optional(isNumber),
    artist: record({ id: optional(isString), name: isString }),
    album: record({
        id: optional(isString),
        title: isString,
        coverArt: optional(isString),
        albumLoudnessLufs: optional(isNumber),
        albumTruePeakDb: optional(isNumber),
    }),
    source: optional(oneOf("local", "tidal", "youtube", "federated")),
    mediaSource: optional(isMediaSource),
    streamSource: optional(isStreamSource),
    peer: optional(record({ id: isId, name: isString, online: isBoolean })),
    provider: optional(
        record({
            source: isMediaSource,
            providerTrackId: optional(isId),
            ...providerIds,
        }),
    ),
    ...providerIds,
});

/** A playable provider entry without its id would fall back to the library stream. */
function hasStreamIdentity(track: Record<string, unknown>): boolean {
    if (track.streamSource === "tidal") return Boolean(track.tidalTrackId);
    if (
        track.streamSource === "youtube" ||
        track.streamSource === "youtube-direct"
    )
        return Boolean(track.youtubeVideoId);
    return true;
}

function isContinueItem(value: unknown): value is ContinueItem {
    if (!isApiRecord(value) || !isApiRecord(value.track)) return false;
    const { availability, track } = value;
    return (
        hasTrackFields(track) &&
        (availability === "available"
            ? hasStreamIdentity(track)
            : oneOf(...SKIP_REASONS)(availability))
    );
}

function isPermutation(value: unknown, length: number): boolean {
    return (
        Array.isArray(value) &&
        value.length === length &&
        value.every(
            (index) => Number.isInteger(index) && index >= 0 && index < length,
        ) &&
        new Set(value).size === length
    );
}

const hasSnapshotFields = record({
    lastPlayedAt: isTime,
    isShuffle: isBoolean,
    currentTime: isDuration,
});

function isSnapshot(value: unknown): value is ContinueSnapshot {
    if (!isApiRecord(value) || !hasSnapshotFields(value)) return false;
    const { items, currentIndex, currentTime, shuffleOrder } = value;
    if (
        !Array.isArray(items) ||
        items.length > MAX_ITEMS ||
        !items.every(isContinueItem)
    )
        return false;
    // An index that is not a valid array position finds no entry.
    const current = items.find((_, index) => index === currentIndex);
    return (
        current !== undefined &&
        Number(currentTime) <= current.track.duration &&
        (shuffleOrder === null || isPermutation(shuffleOrder, items.length))
    );
}

/** Reject a response that the player could not restore completely. */
export function parseContinueLookup(value: unknown): ContinueLookup {
    if (isApiRecord(value)) {
        const { status, snapshot } = value;
        if (status === "stale" || status === "unsupported" || status === "none")
            return { status };
        if (status === "available" && isSnapshot(snapshot))
            return { status, snapshot };
    }
    throw new Error("Unexpected continue response");
}
