import type { Podcast as PodcastDetail } from "@/features/podcast/types";
import { api } from "./api";
import type {
    Audiobook,
    Podcast,
    Track,
    useAudioState,
} from "./audio-state-context";
import { markRemoteTrackChange } from "./audio-engine/playbackAdvanceOrigin";
import { withResumableProgress } from "./audio/episode-resume";
import { clampNonNegativePlaybackTime } from "./audio-playback-normalization";
import { frontendLogger } from "./logger";
import { saveTrackPosition } from "./persisted-playback-position";
import {
    parsePlaybackStateSaveTimestamp,
    shouldSkipPlaybackStatePoll,
} from "./playback-state-cadence";
import {
    findRemoteQueueTrackForRestore,
    isNonLibraryTrackId,
    normalizeQueueIndex,
    queuesMatchByTrackId,
    resolveServerPlaybackPollDecision,
} from "./playback-state-reconciliation";
import type {
    PlaybackStorageKeys,
    usePlaybackStorage,
} from "./playbackStorage";
import { resolveHydratedPlaybackIntent } from "./playback-intent";
import { queueDebugLog } from "./queueDebug";
import {
    isEpisodeQueueItem,
    normalizeQueueItems,
    type QueueItem,
} from "./queue-item";
import {
    readMigratingStorageItem as readStorage,
    removeMigratingStorageItem,
    writeMigratingStorageItem,
} from "./storage-migration";

type Player = ReturnType<typeof useAudioState>;
type Storage = ReturnType<typeof usePlaybackStorage>;
type Snapshot = {
    type: NonNullable<Player["playbackType"]>;
    id: string;
    updatedAtMs: number;
    queue: QueueItem[] | null;
    index: number;
    shuffle: boolean | undefined;
    time: number | null;
    isPlaying?: boolean;
};
type Media =
    | { type: "track"; track: Track }
    | { type: "podcast"; podcast: Podcast }
    | { type: "audiobook"; audiobook: Audiobook };
type Restore = {
    player: Player;
    storage: Storage;
    active: () => boolean;
    startup: boolean;
    setPlaying: (value: boolean) => void;
};

function hasStatus(error: unknown, status: number) {
    return (
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        error.status === status
    );
}

/** Distinguish a session that needs reauthentication from a transient read failure. */
export function isAuthExpiryError(error: unknown): boolean {
    return hasStatus(error, 401);
}

function parseSnapshot(value: unknown): Snapshot | null {
    if (!value || typeof value !== "object") return null;
    const raw = value as Record<string, unknown>;
    const type = raw.playbackType;
    if (type !== "track" && type !== "audiobook" && type !== "podcast")
        return null;
    const id = raw[type + "Id"];
    if (typeof id !== "string" || !id.trim()) return null;
    const queue = Array.isArray(raw.queue)
        ? normalizeQueueItems(raw.queue)
        : null;
    const time = raw.currentTime;
    const updatedAtMs =
        typeof raw.updatedAt === "string" ? Date.parse(raw.updatedAt) : NaN;
    return {
        type,
        id,
        queue,
        updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
        isPlaying:
            typeof raw.isPlaying === "boolean" ? raw.isPlaying : undefined,
        index: normalizeQueueIndex(raw.currentIndex, queue?.length ?? 0),
        shuffle: typeof raw.isShuffle === "boolean" ? raw.isShuffle : undefined,
        time:
            typeof time === "number" && Number.isFinite(time)
                ? clampNonNegativePlaybackTime(time)
                : null,
    };
}

async function findEpisode(id: string): Promise<Podcast | null> {
    const [showId, episodeId] = id.split(":");
    if (!showId || !episodeId) return null;
    const show: PodcastDetail | null = await api.getPodcast(showId);
    if (!show || !Array.isArray(show.episodes)) return null;
    const episode = show.episodes.find((item) => item?.id === episodeId);
    if (!episode) return null;
    return {
        id,
        title: episode.title,
        podcastTitle: show.title,
        coverUrl: show.coverUrl,
        duration: episode.duration,
        progress: episode.progress,
    };
}

/** Update progress for a previously saved spoken item while it is still selected. */
export async function refreshSpokenProgress({
    player,
    active,
}: Restore): Promise<void> {
    const book = player.currentAudiobook;
    const podcast = player.currentPodcast;
    if (book && typeof book.id === "string" && book.id) {
        const fresh = await api.getAudiobook(book.id);
        if (active() && fresh?.id === book.id && fresh.progress)
            player.setCurrentAudiobook((prev) =>
                prev === book ? { ...book, progress: fresh.progress } : prev,
            );
    } else if (podcast && typeof podcast.id === "string") {
        const fresh = await findEpisode(podcast.id);
        if (active() && fresh?.progress)
            player.setCurrentPodcast((prev) =>
                prev === podcast
                    ? withResumableProgress({
                          ...podcast,
                          progress: fresh.progress,
                      })
                    : prev,
            );
    }
}

async function resolveMedia({
    type,
    id,
    queue,
}: Snapshot): Promise<Media | "missing" | null> {
    if (type === "audiobook") {
        const audiobook = await api.getAudiobook(id);
        return audiobook?.id === id ? { type, audiobook } : null;
    }
    if (type === "podcast") {
        const podcast = await findEpisode(id);
        return podcast
            ? { type, podcast: withResumableProgress(podcast) }
            : null;
    }
    // Provider IDs cannot be checked against the local library.
    const remote = findRemoteQueueTrackForRestore(id, queue);
    if (remote && !isEpisodeQueueItem(remote)) return { type, track: remote };
    if (isNonLibraryTrackId(id)) return null;
    try {
        const track: Track | null = await api.getTrack(id);
        return track?.id === id ? { type, track } : null;
    } catch (error) {
        if (hasStatus(error, 404)) return "missing";
        throw error;
    }
}

function selectMedia(player: Player, media: Media | null) {
    const track = media?.type === "track" ? media.track : null;
    if (track) markRemoteTrackChange(player.currentTrack?.id ?? null, track.id);
    player.setCurrentTrack(track);
    player.setCurrentAudiobook(
        media?.type === "audiobook" ? media.audiobook : null,
    );
    player.setCurrentPodcast(media?.type === "podcast" ? media.podcast : null);
    player.setPlaybackType(media?.type ?? null);
}

function applyQueue({ player, startup }: Restore, snapshot: Snapshot) {
    const { queue, index, shuffle } = snapshot;
    const changed = queue && !queuesMatchByTrackId(player.queue, queue);
    if (!startup && (!queue?.length || (!changed && snapshot.type !== "track")))
        return;
    if (changed) player.setQueue(queue);
    // The order belongs to the replaced queue, or to this queue before edits
    // with shuffle off. Without an order, the queue plays in list order.
    if (changed || (shuffle && !player.isShuffle)) player.setShuffleIndices([]);
    if (queue) player.setCurrentIndex(index);
    if (shuffle !== undefined) player.setIsShuffle(shuffle);
}

function restoreTime(keys: PlaybackStorageKeys, { time, id, type }: Snapshot) {
    if (time === null) return;
    if (type === "track") saveTrackPosition(keys, id, time);
    else {
        writeMigratingStorageItem(keys.CURRENT_TIME, String(time));
        removeMigratingStorageItem(keys.CURRENT_TIME_TRACK_ID);
    }
}

function wasCleared({ storage, player }: Restore) {
    if (player.queue.length > 0) return false;
    const key = storage.keys.QUEUE_CLEARED_AT;
    const clearedAt = parsePlaybackStateSaveTimestamp(readStorage(key));
    if (clearedAt === 0) return false;
    if (Date.now() - clearedAt < 60_000) return true;
    removeMigratingStorageItem(key);
    return false;
}

function applyIntent(request: Restore, server: Snapshot) {
    if (!request.startup || server.isPlaying === undefined) return;
    request.setPlaying(resolveHydratedPlaybackIntent(server, false));
}

function shouldApply(request: Restore, server: Snapshot, lastSave: number) {
    const { player, startup } = request;
    if (
        !startup &&
        server.updatedAtMs <= (player.lastServerSync?.getTime() ?? 0)
    )
        return false;
    const localMediaId =
        player.currentTrack?.id ||
        player.currentAudiobook?.id ||
        player.currentPodcast?.id ||
        null;
    const decision = resolveServerPlaybackPollDecision({
        localPlaybackType: player.playbackType,
        localMediaId,
        localQueue: player.queue,
        localLastSaveAtMs: lastSave,
        serverPlaybackType: server.type,
        serverMediaId: server.id,
        serverQueue: server.queue,
        serverUpdatedAtMs: server.updatedAtMs,
    });
    if (!decision.shouldApplyServerSnapshot) {
        if (decision.reason === "media_unchanged") applyIntent(request, server);
        queueDebugLog("Ignored server playback snapshot", {
            reason: decision.reason,
            startup,
            localQueueLen: player.queue.length,
            serverQueueLen: server.queue?.length ?? 0,
        });
        if (!startup) player.setLastServerSync(new Date(server.updatedAtMs));
    }
    return decision.shouldApplyServerSnapshot;
}

/** Clear the session's server state for a queue reset or a confirmed missing track. */
export async function clearSavedPlayback(
    isCurrent: () => boolean,
): Promise<boolean> {
    if (!isCurrent()) return false;
    try {
        await api.clearPlaybackState();
        return true;
    } catch {
        frontendLogger
            .child("AudioState")
            .warn("Unable to clear saved playback");
        return false;
    }
}

function savedAt(keys: PlaybackStorageKeys) {
    return parsePlaybackStateSaveTimestamp(
        readStorage(keys.LAST_PLAYBACK_STATE_SAVE_AT),
    );
}

async function discardMissingTrack(
    { player, storage }: Restore,
    stillCurrent: () => boolean,
) {
    if (!(await storage.clearRemote()) || !stillCurrent()) return;
    selectMedia(player, null);
    player.setQueue([]);
    player.setCurrentIndex(0);
}

/**
 * Resolve the full selection before publishing any part of a saved server queue.
 * Returns true when the server was read and the selection in this browser stays.
 */
export async function restorePlayback(request: Restore): Promise<boolean> {
    const { player, storage, active, startup } = request;
    const lastSave = savedAt(storage.keys);
    if (
        (!startup && shouldSkipPlaybackStatePoll(lastSave)) ||
        wasCleared(request)
    )
        return false;
    // Another tab may have saved or cleared this listener's queue during either read.
    const clearedAt = readStorage(storage.keys.QUEUE_CLEARED_AT);
    const stillCurrent = () =>
        active() &&
        savedAt(storage.keys) === lastSave &&
        readStorage(storage.keys.QUEUE_CLEARED_AT) === clearedAt;
    const result: unknown = await api.getPlaybackState();
    if (!stillCurrent()) return false;
    const server = parseSnapshot(result);
    if (!server || !shouldApply(request, server, lastSave)) return true;
    const media = await resolveMedia(server);
    if (!stillCurrent() || !media) return false;
    if (media === "missing") {
        await discardMissingTrack(request, stillCurrent);
        return false;
    }
    if (startup || !player.playbackType) restoreTime(storage.keys, server);
    applyIntent(request, server);
    selectMedia(player, media);
    applyQueue(request, server);
    if (!startup) player.setLastServerSync(new Date(server.updatedAtMs));
    return false;
}
