/**
 * Pure policies for podcast-episode progress across queue media switches.
 *
 * When the player lands on an episode queue item, saved listening progress is
 * fetched asynchronously and must be baked into the media state before the
 * audio load so the engine starts at the resume position deterministically.
 * By the time the fetch settles the user may have skipped to other media;
 * {@link resolveEpisodeStartPosition} decides whether the episode may still
 * start (and from where), so a stale resolution can never (re)start media the
 * user has moved away from.
 *
 * Conversely, when the player switches OFF a playing episode (manual skip,
 * play-now, podcast-page selection) the episode's position must be persisted
 * first; {@link resolveEpisodeProgressSaveOnSwitch} decides whether and what
 * to save.
 */

import { clampPlaybackTimeToUpperBound } from "../audio-playback-normalization";
import type { ListenedPosition } from "./episodeListening";
import type { ProgressSave } from "./progressWriter";

/** Saved progress shape of a podcast episode used for resume decisions. */
export interface EpisodeResumeProgress {
    currentTime: number;
    isFinished?: boolean;
}

/** Input for {@link resolveEpisodeStartPosition}. */
export interface ResolveEpisodeStartPositionInput {
    /** Composite "podcastId:episodeId" id the progress lookup was started for. */
    itemId: string;
    /** Id of the media that is active at the time the lookup settles. */
    activeMediaId: string | null;
    /** Saved progress of the fetched episode, when any. */
    progress: EpisodeResumeProgress | null | undefined;
    /** Episode duration in seconds, used as the start-position upper bound. */
    duration: number;
}

/**
 * Decides whether an episode queue item may still start once its saved
 * progress is known, and from which position. Returns `null` when the user
 * has already moved on to other media (stale lookup); otherwise returns the
 * resume position, falling back to the episode start when there is no
 * resumable progress.
 */
export function resolveEpisodeStartPosition(
    input: ResolveEpisodeStartPositionInput,
): { startAt: number } | null {
    const { itemId, activeMediaId, progress, duration } = input;
    if (activeMediaId !== itemId) return null;
    if (!progress || progress.isFinished) return { startAt: 0 };

    const startAt = clampPlaybackTimeToUpperBound(
        progress.currentTime,
        duration || progress.currentTime,
    );
    return { startAt };
}

/**
 * Sets the progress that playback starts from. The player loads an episode at
 * `progress.currentTime`, and a finished one stores its end there.
 */
export function withResumableProgress<
    T extends {
        id: string;
        duration: number;
        progress?: EpisodeResumeProgress | null;
    },
>(episode: T): T {
    const { id, progress, duration } = episode;
    if (!progress) return episode;
    const start = resolveEpisodeStartPosition({
        itemId: id,
        activeMediaId: id,
        progress,
        duration,
    });
    return {
        ...episode,
        progress: { ...progress, currentTime: start?.startAt ?? 0 },
    };
}

/** Pauses, intervals and switches save on their own. The rest is a choice. */
function isAutomaticSave({ intent, isFinished }: ProgressSave): boolean {
    return (!intent || intent === "switch") && !isFinished;
}

/**
 * Whether an automatic save holds no listening that is still unsaved. It would
 * add nothing, and could overwrite another device.
 */
export function isIdleEpisodeSave(
    save: ProgressSave,
    listened: ListenedPosition | null,
): boolean {
    return (
        save.kind === "podcast" &&
        isAutomaticSave(save) &&
        save.id !== listened?.id
    );
}

/**
 * Takes the position of an automatic save from the listening it stands for. The
 * engine can still be on its way to a seek target, and the paused player clock
 * can fall back to the position where the episode was loaded.
 */
export function withListenedPosition(
    save: ProgressSave,
    listened: ListenedPosition | null,
): ProgressSave {
    return isAutomaticSave(save) && listened?.id === save.id
        ? { ...save, currentTime: listened.position }
        : save;
}

/** Smaller differences are save timing, not listening on another device. */
const CONTINUE_TOLERANCE_SEC = 2;

/** Input for {@link resolveEpisodeContinuation}. */
export interface ResolveEpisodeContinuationInput {
    /** Saved progress, or null when there is none or the lookup failed. */
    progress: EpisodeResumeProgress | null | undefined;
    /** Position at which this playback started. */
    startedAt: number;
    /** Position when the lookup settles. */
    position: number;
}

/**
 * Decides where a started episode must continue because another device moved on.
 * Returns `null` to play on: nothing changed, or the episode was finished there.
 */
export function resolveEpisodeContinuation(
    input: ResolveEpisodeContinuationInput,
): number | null {
    const { progress, startedAt, position } = input;
    if (!progress || progress.isFinished) return null;
    const played = Math.max(0, position - startedAt);
    const difference = Math.abs(progress.currentTime - startedAt);
    return difference > CONTINUE_TOLERANCE_SEC + played
        ? progress.currentTime
        : null;
}

/**
 * How close (seconds) to the episode end a position must be to count as a
 * natural end. The orchestrator's ended handler persists the finished state
 * itself; switch-saves inside this window are suppressed so they can never
 * race it and un-finish the episode.
 */
export const EPISODE_END_SAVE_EPSILON_SEC = 1.5;

/** Input for {@link resolveEpisodeProgressSaveOnSwitch}. */
export interface ResolveEpisodeProgressSaveOnSwitchInput {
    /** Playback type at the moment the player is about to switch media. */
    playbackType: "track" | "audiobook" | "podcast" | null;
    /** Composite "podcastId:episodeId" id of the playing episode, if any. */
    currentPodcastId: string | null;
    /** Id of the media the player is switching to. */
    nextMediaId: string | null;
    /** Playback position of the playing episode, in seconds. */
    currentTime: number;
    /** Engine-reported duration in seconds, preferred when available. */
    engineDuration: number;
    /** Episode duration from metadata, used when the engine has none. */
    episodeDuration: number;
}

/**
 * Decides whether the playing episode's position should be persisted before
 * the player switches to other media, and with what payload. Returns `null`
 * when no episode is playing, when the "switch" targets the same episode,
 * when there is nothing worth saving yet, or when the episode just ended
 * naturally (the ended handler owns the finished save).
 */
export function resolveEpisodeProgressSaveOnSwitch(
    input: ResolveEpisodeProgressSaveOnSwitchInput,
): {
    podcastId: string;
    episodeId: string;
    currentTime: number;
    duration: number;
} | null {
    const {
        playbackType,
        currentPodcastId,
        nextMediaId,
        currentTime,
        engineDuration,
        episodeDuration,
    } = input;
    if (playbackType !== "podcast" || !currentPodcastId) return null;
    if (nextMediaId === currentPodcastId) return null;
    if (!(currentTime > 0)) return null;

    const [podcastId, episodeId] = currentPodcastId.split(":");
    if (!podcastId || !episodeId) return null;

    const duration = engineDuration || episodeDuration || 0;
    if (
        duration > 0 &&
        currentTime >= duration - EPISODE_END_SAVE_EPSILON_SEC
    ) {
        return null;
    }

    return { podcastId, episodeId, currentTime, duration };
}
