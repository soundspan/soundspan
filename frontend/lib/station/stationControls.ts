/**
 * Station rules for the player actions. Actions that replace the queue end the
 * station. Actions that add to the queue keep it running, and the added songs
 * belong to the listener.
 */
import type { AudioControlsContextType } from "@/lib/audio-controls-types";
import type { QueueAdvanceAction } from "@/lib/audio/queue-advance-policy";
import { claimTrack } from "./stationQueue";

/** The session operations that player actions need. */
export interface StationGate {
    isActive: () => boolean;
    end: () => void;
    /** Prepare a move to a queue entry that repeats the current song. */
    prepareMove: (action: QueueAdvanceAction) => void;
}

type ReplacingActions = Pick<
    AudioControlsContextType,
    | "playTrack"
    | "playTracks"
    | "playAudiobook"
    | "playPodcast"
    | "clearQueue"
    | "setUpcoming"
    | "restoreQueue"
    | "startVibeMode"
>;
type AddingActions = Pick<
    AudioControlsContextType,
    "playNow" | "playNext" | "addToQueue" | "addTracksToQueue"
>;

function replacingActions(
    controls: AudioControlsContextType,
    { isActive, end }: StationGate,
): ReplacingActions {
    return {
        playTrack: (track) => {
            end();
            controls.playTrack(claimTrack(track));
        },
        playTracks: (tracks, ...rest) => {
            if (tracks.length > 0) end();
            controls.playTracks(tracks.map(claimTrack), ...rest);
        },
        playAudiobook: (audiobook) => {
            const started = controls.playAudiobook(audiobook);
            if (started) end();
            return started;
        },
        playPodcast: (...args) => {
            end();
            controls.playPodcast(...args);
        },
        clearQueue: () => {
            end();
            controls.clearQueue();
        },
        setUpcoming: (tracks, ...rest) => {
            const changed = controls.setUpcoming(
                tracks.map(claimTrack),
                ...rest,
            );
            if (changed) end();
            return changed;
        },
        restoreQueue: (restore) => {
            const restored = controls.restoreQueue(restore);
            if (restored) end();
            return restored;
        },
        startVibeMode: async (options) => {
            // The station owns the end of the queue, even with nothing to add.
            if (options?.automatic && isActive()) {
                return { success: false, trackCount: 0 };
            }
            if (options?.track) end();
            const result = await controls.startVibeMode(options);
            if (result.success) end();
            return result;
        },
    };
}

function addingActions(controls: AudioControlsContextType): AddingActions {
    return {
        playNow: (track) => controls.playNow(claimTrack(track)),
        playNext: (track) => controls.playNext(claimTrack(track)),
        addToQueue: (track, options) =>
            controls.addToQueue(claimTrack(track), options),
        addTracksToQueue: (tracks, options) =>
            controls.addTracksToQueue(tracks.map(claimTrack), options),
    };
}

function movingActions(
    controls: AudioControlsContextType,
    { prepareMove }: StationGate,
): Pick<AudioControlsContextType, "next" | "advanceQueue" | "previous"> {
    return {
        next: () => {
            prepareMove("next");
            controls.next();
        },
        advanceQueue: (origin) => {
            prepareMove("next");
            controls.advanceQueue(origin);
        },
        previous: () => {
            prepareMove("previous");
            controls.previous();
        },
    };
}

/** Wrap the player actions with the station rules. */
export function withStationRules(
    controls: AudioControlsContextType,
    gate: StationGate,
): AudioControlsContextType {
    return {
        ...controls,
        ...replacingActions(controls, gate),
        ...addingActions(controls),
        ...movingActions(controls, gate),
    };
}
