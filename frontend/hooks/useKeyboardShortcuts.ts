import { useEffect } from "react";
import {
    useAudioControls,
    useAudioState,
    useAudioVolumeMode,
    usePlaybackStatus,
} from "@/lib/audio-context";
import { useIsTV } from "@/lib/tv-utils";

function isReservedKey(event: KeyboardEvent) {
    if (
        event.defaultPrevented ||
        event.isComposing ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
    )
        return true;

    const target = event.target;
    if (!(target instanceof Element)) return false;
    if (target instanceof HTMLElement && target.isContentEditable) return true;
    if (
        target.closest(
            'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="slider"]',
        )
    )
        return true;
    return (
        event.key === " " &&
        !!target.closest(
            'button, summary, [role="button"], [role="checkbox"], [role="switch"], [role="radio"], [role="menuitem"], [role="tab"]',
        )
    );
}

type Actions = ReturnType<typeof useAudioControls>;

function runTrackShortcut(event: KeyboardEvent, actions: Actions) {
    switch (event.key.toLowerCase()) {
        case "n":
            return actions.next();
        case "p":
            if (!event.shiftKey) actions.previous();
            return;
        case "s":
            return actions.toggleShuffle();
    }
}

function runShortcut(
    event: KeyboardEvent,
    actions: Actions,
    isPlaying: boolean,
    volume: number,
    isTrack: boolean,
) {
    if (isReservedKey(event)) return;
    switch (event.key.toLowerCase()) {
        case " ":
            event.preventDefault();
            return isPlaying ? actions.pause() : actions.resume();
        case "arrowright":
            event.preventDefault();
            return actions.skipForward(10);
        case "arrowleft":
            event.preventDefault();
            return actions.skipBackward(10);
        case "arrowup":
            event.preventDefault();
            return actions.setVolume(Math.min(volume + 0.1, 1));
        case "arrowdown":
            event.preventDefault();
            return actions.setVolume(Math.max(volume - 0.1, 0));
        case "m":
            return actions.toggleMute();
        default:
            if (isTrack) runTrackShortcut(event, actions);
    }
}

/** Bind global playback keys while media is loaded. Focused controls keep their own keys. */
export function useKeyboardShortcuts() {
    const isTV = useIsTV();
    const { playbackType } = useAudioState();
    const { volume } = useAudioVolumeMode();
    const { isPlaying } = usePlaybackStatus();
    const actions = useAudioControls();

    useEffect(() => {
        if (isTV || !playbackType) return;
        const onKeyDown = (event: KeyboardEvent) =>
            runShortcut(
                event,
                actions,
                isPlaying,
                volume,
                playbackType === "track",
            );
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [isTV, playbackType, actions, isPlaying, volume]);
}
