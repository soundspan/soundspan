import { z } from "zod";
import type {
    CanonicalMediaProviderIdentity,
    CanonicalMediaSource,
    RemoteMediaSource,
} from "@soundspan/media-metadata-contract";
import { resolveCanonicalMediaSource } from "@soundspan/media-metadata-contract";
import {
    normalizeLocalTrack,
    type UnifiedLocalTrackRecord,
    type UnifiedTrackResponse,
} from "./unifiedTrackResponse";

/** A saved queue is offered for one day after its last personal playback. */
export const CONTINUE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Largest queue a save keeps. */
export const MAX_SAVED_QUEUE_ITEMS = 100;
/** A position this close to the end restarts the same track. */
export const CONTINUE_END_MARGIN_SECONDS = 5;

const queueNumberSchema = z.number().finite().nonnegative().catch(0);

const savedTrackSchema = z.object({
    itemType: z.literal("track").default("track"),
    id: z.string().min(1),
    title: z.string().catch("Unknown"),
    duration: queueNumberSchema,
    mediaSource: z.unknown().optional(),
    streamSource: z.unknown().optional(),
    tidalTrackId: z.number().int().positive().optional().catch(undefined),
    youtubeVideoId: z.string().min(1).optional().catch(undefined),
    youtubeAudioFormat: z.enum(["mp4", "webm"]).optional().catch(undefined),
    artist: z
        .object({ id: z.string().catch(""), name: z.string() })
        .nullable()
        .catch(null),
    album: z
        .object({
            id: z.string().catch(""),
            title: z.string(),
            coverArt: z.string().nullable().catch(null),
        })
        .nullable()
        .catch(null),
});
const savedEpisodeSchema = z.object({ itemType: z.literal("episode") });
const savedQueueSchema = z
    .array(z.union([savedEpisodeSchema, savedTrackSchema]))
    .min(1);

/** One music entry of a saved queue. */
export type SavedTrack = z.infer<typeof savedTrackSchema>;

/** Stored playback columns that decide whether a queue can be continued. */
export interface SavedPlaybackRow {
    playbackType: string;
    trackId: string | null;
    queue: unknown;
    currentIndex: number;
    currentTime: number;
    isShuffle: boolean;
    shuffleOrder: unknown;
    isMixedQueue: boolean;
    lastPlayedAt: Date | null;
}

/** A consistent music queue saved by another device. */
export interface SavedMusicQueue {
    tracks: SavedTrack[];
    currentIndex: number;
    currentTime: number;
    isShuffle: boolean;
    shuffleOrder: number[] | null;
    lastPlayedAt: Date;
}

/** Outcome of choosing among the other devices' snapshots. */
export type ContinuationChoice =
    | { status: "available"; queue: SavedMusicQueue }
    | { status: "stale" | "unsupported" | "none" };

/** Whether the receiving account can play a saved entry. */
export type ContinuationAvailability =
    "available" | "removed" | "peer_offline" | "provider_unavailable";

/** Playable identity and display metadata, without stream URLs. */
export interface ContinuationTrack extends Omit<
    UnifiedTrackResponse,
    "provider"
> {
    itemType: "track";
    mediaSource: CanonicalMediaSource;
    provider: CanonicalMediaProviderIdentity;
    streamSource?: RemoteMediaSource;
    tidalTrackId?: number;
    youtubeVideoId?: string;
    youtubeAudioFormat?: "mp4" | "webm";
}

/** A queue position resolved for the receiving account. */
export interface ContinuationItem {
    availability: ContinuationAvailability;
    track: ContinuationTrack;
}

/** Streaming services the receiving account can use. */
export interface ContinuationProviders {
    tidal: boolean;
    youtube: boolean;
}

/** Accept an order only when it lists every queue index exactly once. */
export function parseShuffleOrder(
    value: unknown,
    queueLength: number,
): number[] | null {
    // Bound untrusted input before looking at its elements.
    if (
        !Array.isArray(value) ||
        value.length !== queueLength ||
        queueLength === 0 ||
        queueLength > MAX_SAVED_QUEUE_ITEMS
    )
        return null;
    const index = z
        .number()
        .int()
        .min(0)
        .max(queueLength - 1);
    const parsed = z.array(index).safeParse(value);
    if (!parsed.success) return null;
    return new Set(parsed.data).size === queueLength ? parsed.data : null;
}

/** Keep a position inside the track and restart one that has effectively ended. */
export function clampContinuationPosition(
    seconds: number,
    duration: number,
): number {
    if (!Number.isFinite(seconds) || seconds <= 0) return 0;
    if (!Number.isFinite(duration) || duration <= 0) return 0;
    return seconds >= duration - CONTINUE_END_MARGIN_SECONDS ? 0 : seconds;
}

type RowKind =
    | { kind: "music"; queue: SavedMusicQueue }
    | { kind: "unsupported"; lastPlayedAt: Date }
    | { kind: "spoken" };

function isSavedTrack(
    item: z.infer<typeof savedQueueSchema>[number],
): item is SavedTrack {
    return item.itemType === "track";
}

function classifyRow(row: SavedPlaybackRow): RowKind {
    const { lastPlayedAt } = row;
    if (!lastPlayedAt || row.playbackType === "audiobook")
        return { kind: "spoken" };
    const parsed = savedQueueSchema.safeParse(row.queue);
    const items = parsed.success ? parsed.data : [];
    const tracks = items.filter(isSavedTrack);
    if (
        row.playbackType !== "track" &&
        tracks.length === 0 &&
        !row.isMixedQueue
    )
        return { kind: "spoken" };
    if (
        row.isMixedQueue ||
        row.playbackType !== "track" ||
        tracks.length !== items.length ||
        !row.trackId ||
        tracks[row.currentIndex]?.id !== row.trackId
    )
        return { kind: "unsupported", lastPlayedAt };
    return {
        kind: "music",
        queue: {
            tracks,
            currentIndex: row.currentIndex,
            currentTime: row.currentTime,
            isShuffle: row.isShuffle,
            shuffleOrder: parseShuffleOrder(row.shuffleOrder, tracks.length),
            lastPlayedAt,
        },
    };
}

/** Current media and queue of a stored row or an incoming save. */
export interface SnapshotIdentity {
    mediaId: string | null;
    /** Undefined when a save leaves the stored queue in place. */
    queue: unknown;
}

const queueIdsSchema = z.array(z.object({ id: z.string() })).catch([]);

function containsMedia(queue: unknown, mediaId: string | null): boolean {
    if (!mediaId) return false;
    return queueIdsSchema.parse(queue).some(({ id }) => id === mediaId);
}

/**
 * Tell whether a paused save still describes the queue that was played. The
 * saved window moves with the current entry, so whole queues are not compared.
 */
export function isSameListening(
    stored: SnapshotIdentity,
    saved: SnapshotIdentity,
): boolean {
    return (
        (stored.mediaId !== null && stored.mediaId === saved.mediaId) ||
        containsMedia(saved.queue, stored.mediaId) ||
        containsMedia(stored.queue, saved.mediaId)
    );
}

/** Choose the first recent music queue. Rows must be ordered by last playback, newest first. */
export function chooseContinuation(
    rows: readonly SavedPlaybackRow[],
    now: Date,
): ContinuationChoice {
    const oldest = now.getTime() - CONTINUE_WINDOW_MS;
    let status: "stale" | "unsupported" | "none" = "none";
    for (const row of rows) {
        const result = classifyRow(row);
        if (result.kind === "spoken") continue;
        const playedAt =
            result.kind === "music"
                ? result.queue.lastPlayedAt
                : result.lastPlayedAt;
        const recent = playedAt.getTime() >= oldest;
        if (result.kind === "music" && recent)
            return { status: "available", queue: result.queue };
        if (result.kind === "unsupported" && recent) status = "unsupported";
        if (result.kind === "music" && status === "none") status = "stale";
    }
    return { status };
}

/** Resolve the canonical source of a saved entry. */
export function savedTrackSource(track: SavedTrack): CanonicalMediaSource {
    return resolveCanonicalMediaSource(track);
}

/** Library and peer entries are looked up in the catalog; provider entries are not. */
export function isCatalogTrack(track: SavedTrack): boolean {
    const source = savedTrackSource(track);
    return source === "local" || source === "peer";
}

function savedDisplay(track: SavedTrack) {
    return {
        itemType: "track" as const,
        id: track.id,
        title: track.title,
        duration: track.duration,
        trackNo: null,
        artist: {
            id: track.artist?.id || null,
            name: track.artist?.name ?? "Unknown Artist",
        },
        album: {
            id: track.album?.id || null,
            title: track.album?.title ?? "Unknown Album",
            coverArt: track.album?.coverArt ?? null,
        },
    };
}

function resolveCatalogItem(
    track: SavedTrack,
    row: UnifiedLocalTrackRecord | undefined,
): ContinuationItem {
    if (!row) {
        const peer = savedTrackSource(track) === "peer";
        const mediaSource = peer ? ("peer" as const) : ("local" as const);
        return {
            availability: "removed",
            track: {
                ...savedDisplay(track),
                source: peer ? "federated" : "local",
                mediaSource,
                provider: { source: mediaSource },
            },
        };
    }
    const current = normalizeLocalTrack(row);
    const federated = row.origin === "FEDERATED";
    const mediaSource = federated ? ("peer" as const) : ("local" as const);
    return {
        availability:
            federated && !current.peer?.online ? "peer_offline" : "available",
        track: {
            ...current,
            itemType: "track",
            source: federated ? "federated" : "local",
            mediaSource,
            provider: { source: mediaSource },
            ...(federated ? { streamSource: "peer" } : {}),
        },
    };
}

function resolveTidalItem(
    track: SavedTrack,
    providers: ContinuationProviders,
): ContinuationItem {
    const { tidalTrackId } = track;
    const connected = providers.tidal ? "available" : "provider_unavailable";
    return {
        availability: tidalTrackId ? connected : "removed",
        track: {
            ...savedDisplay(track),
            source: "tidal",
            mediaSource: "tidal",
            streamSource: "tidal",
            provider: { source: "tidal", tidalTrackId },
            tidalTrackId,
        },
    };
}

function resolveYouTubeItem(
    track: SavedTrack,
    source: "youtube" | "youtube-direct",
    providers: ContinuationProviders,
): ContinuationItem {
    const { youtubeVideoId, youtubeAudioFormat } = track;
    // Pasted YouTube links stream without the YouTube Music integration.
    const usable = source === "youtube-direct" || providers.youtube;
    const connected = usable ? "available" : "provider_unavailable";
    return {
        availability: youtubeVideoId ? connected : "removed",
        track: {
            ...savedDisplay(track),
            source: "youtube",
            mediaSource: source,
            streamSource: source,
            provider: { source, youtubeVideoId, youtubeAudioFormat },
            youtubeVideoId,
            youtubeAudioFormat,
        },
    };
}

/** Resolve one saved entry against the receiving account's catalog and services. */
export function resolveContinuationItem(
    track: SavedTrack,
    catalog: ReadonlyMap<string, UnifiedLocalTrackRecord>,
    providers: ContinuationProviders,
): ContinuationItem {
    const source = savedTrackSource(track);
    if (source === "tidal") return resolveTidalItem(track, providers);
    if (source === "youtube" || source === "youtube-direct")
        return resolveYouTubeItem(track, source, providers);
    return resolveCatalogItem(track, catalog.get(track.id));
}
