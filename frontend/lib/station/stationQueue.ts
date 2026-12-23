/**
 * Pure queue rules of the personal station. Station songs carry the id of the
 * station that added them. Everything without that id belongs to the listener,
 * and no function here removes it.
 */
import type { StationBatchRequest, StationTrackRef } from "@/lib/api/station";
import { listUpcomingIndices } from "@/lib/audio/queue-advance-policy";
import type { Track } from "@/lib/audio-state-context";
import {
    isEpisodeQueueItem,
    type QueueItem,
    type TrackQueueItem,
} from "@/lib/queue-item";
import { toTrackRef } from "@/lib/trackRef";

/** Songs requested at a time. */
export const STATION_BATCH_SIZE = 10;
/** Load more when this many songs or fewer are left. */
export const STATION_REFILL_THRESHOLD = 5;
/** Limits of the station endpoint. */
const MAX_RECENT_TRACKS = 200;
const MAX_RECENT_ARTISTS = 50;

/** The part of the player state that decides what plays next. */
export interface QueuePosition {
    queue: QueueItem[];
    currentIndex: number;
    isShuffle: boolean;
    shuffleIndices: number[];
}

/** Mark songs as added by one station. */
export function tagStationTracks(
    tracks: readonly Track[],
    stationId: string,
): TrackQueueItem[] {
    return tracks.map((track) => ({ ...track, stationId }));
}

/** Whether one station added this item. */
export function isStationItem(item: QueueItem, stationId: string): boolean {
    return !isEpisodeQueueItem(item) && item.stationId === stationId;
}

/** A song that the listener picked. It belongs to the listener from then on. */
export function claimTrack(track: TrackQueueItem): Track {
    if (track.stationId === undefined) return track;
    const { stationId: _stationId, ...claimed } = track;
    return claimed;
}

/** Whether the queue is close to its end. */
export function isRunningLow(position: QueuePosition): boolean {
    return listUpcomingIndices(position).length <= STATION_REFILL_THRESHOLD;
}

/** Remove upcoming items that match. The playing item and history stay. */
export function dropUpcoming(
    position: QueuePosition,
    shouldDrop: (item: QueueItem) => boolean,
): QueuePosition {
    const { queue, currentIndex, isShuffle, shuffleIndices } = position;
    const dropped = new Set(
        listUpcomingIndices(position).filter((index) =>
            shouldDrop(queue[index]),
        ),
    );
    if (dropped.size === 0) return position;
    const newIndex = new Map<number, number>();
    queue.forEach((_item, index) => {
        if (!dropped.has(index)) newIndex.set(index, newIndex.size);
    });
    return {
        queue: queue.filter((_item, index) => !dropped.has(index)),
        currentIndex: newIndex.get(currentIndex) ?? 0,
        isShuffle,
        shuffleIndices: shuffleIndices.flatMap(
            (index) => newIndex.get(index) ?? [],
        ),
    };
}

/** Extend a shuffle order that covers the whole queue with appended items. */
export function appendShuffleIndices(
    shuffleIndices: readonly number[],
    count: number,
): number[] {
    // An empty order means that sequential order applies.
    if (shuffleIndices.length === 0) return [];
    const start = shuffleIndices.length;
    return [
        ...shuffleIndices,
        ...Array.from({ length: count }, (_, offset) => start + offset),
    ];
}

function toStationRef(track: Track): StationTrackRef | null {
    try {
        const ref = toTrackRef(track);
        if ("tidalTrackId" in ref) {
            return { source: "tidal", id: String(ref.tidalTrackId) };
        }
        if ("youtubeVideoId" in ref) {
            return { source: "youtube", id: ref.youtubeVideoId };
        }
        return { source: "library", id: ref.trackId };
    } catch {
        // A song without a usable identity cannot be recognized later either.
        return null;
    }
}

/** Songs in play order: history, the playing song, then upcoming songs. */
function tracksInPlayOrder(position: QueuePosition): Track[] {
    const upcoming = listUpcomingIndices(position);
    const ahead = new Set(upcoming);
    const { queue, isShuffle, shuffleIndices } = position;
    const all =
        isShuffle && shuffleIndices.length > 0
            ? shuffleIndices
            : queue.map((_item, index) => index);
    const heard = all.filter((index) => !ahead.has(index));
    return [...heard, ...upcoming].flatMap((index) => {
        const item = queue[index];
        return item && !isEpisodeQueueItem(item) ? [item] : [];
    });
}

/** Describe the queue to the server, newest last. */
export function buildStationRequest(
    position: QueuePosition,
): StationBatchRequest {
    const tracks = tracksInPlayOrder(position);
    return {
        limit: STATION_BATCH_SIZE,
        recentTracks: tracks
            .flatMap((track) => toStationRef(track) ?? [])
            .slice(-MAX_RECENT_TRACKS),
        recentArtists: tracks
            .map((track) => track.artist?.name ?? "")
            .filter((name) => name.length > 0)
            .slice(-MAX_RECENT_ARTISTS),
    };
}
