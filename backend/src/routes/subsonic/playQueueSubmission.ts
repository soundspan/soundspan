import { parseSongOrEpisodeId } from "../../utils/subsonicIds";

/** One submitted queue entry. Saved queues hold only songs. */
export type SubmittedQueueItem = ReturnType<typeof parseSongOrEpisodeId>;

/** Playback point within a queue of songs. */
export interface QueueCursor {
    currentIndex: number;
    positionMs: number;
}

/** Song and position that the saved queue points at. */
export interface SavedQueueCursor {
    trackId: string;
    positionMs: number;
}

/** Parse every submitted ID in order. Throws on the first invalid one. */
export function parseSubmittedQueue(rawIds: string[]): SubmittedQueueItem[] {
    return rawIds.map(parseSongOrEpisodeId);
}

/** Keep the songs of a submitted queue in order. */
export function submittedSongIds(items: SubmittedQueueItem[]): string[] {
    return items.flatMap(({ type, id }) => (type === "track" ? [id] : []));
}

/** Resolve the classic `current` value: an entry ID, or a legacy index. */
export function resolveClassicCurrentIndex(
    value: unknown,
    items: SubmittedQueueItem[],
): number {
    if (typeof value !== "string") return 0;
    try {
        const requested = parseSongOrEpisodeId(value);
        const matchingIndex = items.findIndex(
            ({ type, id }) => type === requested.type && id === requested.id,
        );
        if (matchingIndex >= 0) return matchingIndex;
    } catch {
        // Fall through to the legacy integer interpretation.
    }
    if (!/^\d+$/.test(value)) return 0;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed < items.length ? parsed : 0;
}

/**
 * Point the saved songs at the submitted entry. When that entry is an episode,
 * keep the music where it was, or continue with the next song from its start.
 */
export function resolveQueueCursor(
    items: SubmittedQueueItem[],
    submitted: QueueCursor,
    saved: SavedQueueCursor | null,
): QueueCursor {
    const songIndex = submittedSongIds(
        items.slice(0, submitted.currentIndex),
    ).length;
    if (items[submitted.currentIndex]?.type !== "podcastEpisode")
        return { currentIndex: songIndex, positionMs: submitted.positionMs };
    const songIds = submittedSongIds(items);
    const savedIndex = saved ? songIds.indexOf(saved.trackId) : -1;
    if (saved && savedIndex >= 0)
        return { currentIndex: savedIndex, positionMs: saved.positionMs };
    return {
        currentIndex: Math.max(0, Math.min(songIndex, songIds.length - 1)),
        positionMs: 0,
    };
}
