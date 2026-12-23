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
/** Played station songs that stay in the queue. */
export const MAX_PLAYED_STATION_SONGS = 50;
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

/** Whether a song streams from a peer or a provider. */
export const isRemoteSong = (track: Track): boolean =>
    Boolean(track.streamSource);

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

/** Queue positions in play order, split at the playing item. */
function splitPlayOrder(position: QueuePosition) {
    const upcoming = listUpcomingIndices(position);
    const ahead = new Set(upcoming);
    const { queue, currentIndex, isShuffle, shuffleIndices } = position;
    const all =
        isShuffle && shuffleIndices.length > 0
            ? shuffleIndices
            : queue.map((_item, index) => index);
    return {
        played: all.filter(
            (index) => index !== currentIndex && !ahead.has(index),
        ),
        upcoming,
    };
}

/** Remove queue positions. The playing item always stays. */
function dropPositions(
    position: QueuePosition,
    indices: readonly number[],
): QueuePosition {
    const { queue, currentIndex, isShuffle, shuffleIndices } = position;
    const dropped = new Set(indices);
    dropped.delete(currentIndex);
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

/** Remove upcoming items that match. The playing item and history stay. */
export function dropUpcoming(
    position: QueuePosition,
    shouldDrop: (item: QueueItem) => boolean,
): QueuePosition {
    const { upcoming } = splitPlayOrder(position);
    return dropPositions(
        position,
        upcoming.filter((index) => shouldDrop(position.queue[index])),
    );
}

/** A smaller queue and the played songs that left it, oldest first. */
export interface TrimmedQueue {
    position: QueuePosition;
    heard: HeardSong[];
}

/** Remove the remote songs that a station added, played or not. */
export function dropRemoteStationSongs(
    position: QueuePosition,
    stationId: string,
): TrimmedQueue {
    const { queue } = position;
    const isRemote = (index: number) => {
        const item = queue[index];
        return (
            isStationItem(item, stationId) &&
            !isEpisodeQueueItem(item) &&
            isRemoteSong(item)
        );
    };
    const { played, upcoming } = splitPlayOrder(position);
    const heard = played.filter(isRemote);
    return {
        position: dropPositions(position, [
            ...heard,
            ...upcoming.filter(isRemote),
        ]),
        heard: describeSongs(heard.map((index) => queue[index])),
    };
}

/** Keep only the newest played station songs, so the queue cannot grow forever. */
export function trimPlayedSongs(
    position: QueuePosition,
    stationId: string,
): TrimmedQueue {
    const { queue } = position;
    const played = splitPlayOrder(position).played.filter((index) =>
        isStationItem(queue[index], stationId),
    );
    const old = played.slice(0, -MAX_PLAYED_STATION_SONGS);
    return {
        position: dropPositions(position, old),
        heard: describeSongs(old.map((index) => queue[index])),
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

/** A song as the server hears about it. */
export interface HeardSong {
    ref: StationTrackRef | null;
    artist: string;
}

function describeSongs(items: readonly QueueItem[]): HeardSong[] {
    return items.flatMap((item) =>
        isEpisodeQueueItem(item)
            ? []
            : [{ ref: toStationRef(item), artist: item.artist?.name ?? "" }],
    );
}

/** Add songs that left the queue to the ones that left it before. */
export const rememberHeard = (
    before: readonly HeardSong[],
    heard: readonly HeardSong[],
): HeardSong[] => [...before, ...heard].slice(-MAX_RECENT_TRACKS);

/**
 * Describe the queue to the server, newest last. `heard` holds played songs
 * that already left the queue.
 */
export function buildStationRequest(
    position: QueuePosition,
    heard: readonly HeardSong[] = [],
): StationBatchRequest {
    const { queue, currentIndex } = position;
    const { played, upcoming } = splitPlayOrder(position);
    const order = [...played, currentIndex, ...upcoming];
    const songs = [
        ...heard,
        ...describeSongs(order.flatMap((index) => queue[index] ?? [])),
    ];
    return {
        limit: STATION_BATCH_SIZE,
        recentTracks: songs
            .flatMap(({ ref }) => ref ?? [])
            .slice(-MAX_RECENT_TRACKS),
        recentArtists: songs
            .map(({ artist }) => artist)
            .filter((name) => name.length > 0)
            .slice(-MAX_RECENT_ARTISTS),
    };
}
