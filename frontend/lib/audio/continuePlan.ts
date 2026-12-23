import type { Track } from "@/lib/audio-state-context";
import { isApiRecord } from "@/lib/api/responseFields";

/** Why a saved entry cannot play for this listener. */
export type SkipReason = "removed" | "peer_offline" | "provider_unavailable";
type Availability = "available" | SkipReason;

/** One saved queue entry resolved for this listener. */
export interface ContinueItem {
    availability: Availability;
    track: Track;
}

/** Queue another device saved, as returned by the server. */
export interface ContinueSnapshot {
    lastPlayedAt: string;
    currentIndex: number;
    currentTime: number;
    isShuffle: boolean;
    shuffleOrder: number[] | null;
    items: ContinueItem[];
}

/** Result of looking for a queue on another device. */
export type ContinueLookup =
    | { status: "available"; snapshot: ContinueSnapshot }
    | { status: "stale" | "unsupported" | "none" };

/** Complete player selection applied in one step. */
export interface QueueRestore {
    queue: Track[];
    currentIndex: number;
    position: number;
    isShuffle: boolean;
    shuffleOrder: number[];
}

/** What the listener confirms before the local queue is replaced. */
export interface ContinuePreview {
    current: ContinueItem;
    position: number;
    lastPlayedAt: string;
    skipped: { reason: SkipReason; count: number }[];
    /** Null when no saved entry can play. */
    start: {
        track: Track;
        /** False when the saved track cannot play and another one is offered. */
        isSavedTrack: boolean;
        remaining: number;
        restore: QueueRestore;
    } | null;
}

const SKIP_REASONS: readonly SkipReason[] = [
    "removed",
    "peer_offline",
    "provider_unavailable",
];

function isContinueItem(value: unknown): value is ContinueItem {
    return (
        isApiRecord(value) &&
        (value.availability === "available" ||
            SKIP_REASONS.some((reason) => reason === value.availability)) &&
        isApiRecord(value.track) &&
        typeof value.track.id === "string" &&
        typeof value.track.title === "string"
    );
}

function isSnapshot(value: unknown): value is ContinueSnapshot {
    return (
        isApiRecord(value) &&
        typeof value.lastPlayedAt === "string" &&
        typeof value.currentTime === "number" &&
        typeof value.isShuffle === "boolean" &&
        (value.shuffleOrder === null || Array.isArray(value.shuffleOrder)) &&
        Array.isArray(value.items) &&
        value.items.every(isContinueItem) &&
        typeof value.currentIndex === "number" &&
        value.items[value.currentIndex] !== undefined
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

function savedPlayOrder({ isShuffle, shuffleOrder, items }: ContinueSnapshot) {
    return isShuffle && shuffleOrder ? shuffleOrder : items.map((_, i) => i);
}

/** Find the saved entry, or the next playable one in play order. */
function findStart(snapshot: ContinueSnapshot, order: number[]) {
    const { items, currentIndex } = snapshot;
    const position = order.indexOf(currentIndex);
    return [...order.slice(position), ...order.slice(0, position)].find(
        (index) => items[index]?.availability === "available",
    );
}

function buildStart(snapshot: ContinueSnapshot): ContinuePreview["start"] {
    const { items, currentIndex, isShuffle, shuffleOrder } = snapshot;
    const order = savedPlayOrder(snapshot);
    const startIndex = findStart(snapshot, order);
    if (startIndex === undefined) return null;
    const kept = items.flatMap((item, index) =>
        item.availability === "available" ? [index] : [],
    );
    const rebased = new Map(kept.map((index, position) => [index, position]));
    const playable = order.flatMap((index) => rebased.get(index) ?? []);
    const queue = kept.map((index) => items[index].track);
    const start = kept.indexOf(startIndex);
    const isSavedTrack = startIndex === currentIndex;
    return {
        track: queue[start],
        isSavedTrack,
        remaining: playable.length - 1 - playable.indexOf(start),
        restore: {
            queue,
            currentIndex: start,
            position: isSavedTrack ? snapshot.currentTime : 0,
            isShuffle,
            shuffleOrder: isShuffle && shuffleOrder ? playable : [],
        },
    };
}

/** Drop entries that cannot play and describe the result for confirmation. */
export function buildContinuePreview(
    snapshot: ContinueSnapshot,
): ContinuePreview {
    return {
        current: snapshot.items[snapshot.currentIndex],
        position: snapshot.currentTime,
        lastPlayedAt: snapshot.lastPlayedAt,
        skipped: SKIP_REASONS.map((reason) => ({
            reason,
            count: snapshot.items.filter((item) => item.availability === reason)
                .length,
        })).filter(({ count }) => count > 0),
        start: buildStart(snapshot),
    };
}

/** Describe when the other device last played, in minutes or hours. */
export function formatPlayedAgo(lastPlayedAt: string, nowMs: number): string {
    const minutes = Math.floor((nowMs - Date.parse(lastPlayedAt)) / 60_000);
    if (!Number.isFinite(minutes) || minutes < 1) return "just now";
    const format = new Intl.RelativeTimeFormat("en", { numeric: "always" });
    return minutes < 60
        ? format.format(-minutes, "minute")
        : format.format(-Math.floor(minutes / 60), "hour");
}
