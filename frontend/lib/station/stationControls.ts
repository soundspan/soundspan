/**
 * Station rules for the player actions. Actions that replace the queue end the
 * station. Actions that add to the queue keep it running, and the added songs
 * belong to the listener.
 */
import type { AudioControlsContextType } from "@/lib/audio-controls-types";
import { claimTrack } from "./stationQueue";
import type { NaturalEnd } from "./useNaturalEnd";

/** The session operations that player actions need. */
export interface StationGate {
    isActive: () => boolean;
    end: () => void;
    naturalEnd: NaturalEnd;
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

/** Tell a song that ended by itself from a decision of the listener. */
function transportActions(
    controls: AudioControlsContextType,
    { naturalEnd }: StationGate,
): Pick<
    AudioControlsContextType,
    "advanceQueue" | "pause" | "play" | "resume"
> {
    return {
        advanceQueue: (origin) => {
            if (origin === null) naturalEnd.mark();
            controls.advanceQueue(origin);
        },
        pause: (options) => {
            naturalEnd.forget();
            controls.pause(options);
        },
        play: () => {
            naturalEnd.forget();
            controls.play();
        },
        resume: (options) => {
            naturalEnd.forget();
            controls.resume(options);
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
        ...transportActions(controls, gate),
    };
}
