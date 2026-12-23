"use client";
import { useCallback, useEffect, useRef, type RefObject } from "react";
import type { useAudioState } from "@/lib/audio-state-context";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { frontendLogger } from "@/lib/logger";
import {
    isAuthExpiryError,
    refreshSpokenProgress,
    restorePlayback,
} from "@/lib/playbackRestoration";
import { notePlaybackIntent } from "@/lib/playback-intent-revision";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { useLatestRef } from "./useLatestRef";
import { resolvePollingJitter } from "./pollingCadence";

type Player = ReturnType<typeof useAudioState>;

function sameSelection(before: Player, after: Player) {
    return (
        before.playbackType === after.playbackType &&
        before.currentTrack === after.currentTrack &&
        before.currentPodcast?.id === after.currentPodcast?.id &&
        before.currentAudiobook?.id === after.currentAudiobook?.id &&
        before.queue === after.queue &&
        before.currentIndex === after.currentIndex &&
        before.isShuffle === after.isShuffle
    );
}

function reportFailure(error: unknown) {
    if (!isAuthExpiryError(error))
        frontendLogger
            .child("AudioState")
            .warn("Unable to restore saved playback");
}

function schedulePolling(poll: () => void) {
    let interval: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout(() => {
        interval = setInterval(poll, 30_000);
    }, resolvePollingJitter(8000));
    return () => {
        clearTimeout(timeout);
        if (interval !== undefined) clearInterval(interval);
    };
}

type RestoreContext = {
    latest: RefObject<Player>;
    startupSelection: RefObject<Player | null>;
    revision: RefObject<number>;
    storage: ReturnType<typeof usePlaybackStorage>;
    setPlaying: (value: boolean) => void;
};

function startRestoration({
    latest,
    startupSelection,
    revision,
    storage,
    setPlaying,
}: RestoreContext) {
    let mounted = true;
    let busy = false;
    const restore = (startup: boolean) => {
        if (
            !mounted ||
            busy ||
            !storage.isCurrent() ||
            isServerUnreachable() ||
            (!startup && document.hidden)
        )
            return;
        const player = latest.current;
        const version = revision.current;
        const active = () =>
            mounted &&
            version === revision.current &&
            storage.isCurrent() &&
            sameSelection(player, latest.current);
        const request = { player, storage, active, startup, setPlaying };
        busy = true;
        if (startup) {
            startupSelection.current = player;
            void refreshSpokenProgress(request).catch(reportFailure);
        }
        void restorePlayback(request)
            .catch(reportFailure)
            .finally(() => {
                if (startup && mounted) startupSelection.current = null;
                busy = false;
            });
    };
    restore(true);
    const stop = schedulePolling(() => restore(false));
    return () => {
        mounted = false;
        stop();
    };
}

/** Keep pending reads behind explicit player actions and avoid echoing a stale paused selection on mount. */
export function usePlaybackRestoration(
    state: Player,
    setPlaying: (value: boolean) => void,
) {
    const revision = useRef(0);
    const startupSelection = useRef<Player | null>(null);
    const latest = useLatestRef(state);
    const storage = usePlaybackStorage();
    useEffect(() => {
        if (!state.isHydrated || !storage.isCurrent()) return;
        return startRestoration({
            latest,
            startupSelection,
            revision,
            storage,
            setPlaying,
        });
    }, [state.isHydrated, storage, latest, setPlaying]);
    const markInteraction = useCallback(() => {
        revision.current += 1;
        startupSelection.current = null;
    }, []);
    const requestPlaying = useCallback(
        (playing: boolean) => {
            markInteraction();
            // Play is recorded by its control, which automatic advances skip.
            if (!playing) notePlaybackIntent();
            setPlaying(playing);
        },
        [markInteraction, setPlaying],
    );
    const awaitingSelection = useCallback(() => {
        const initial = startupSelection.current;
        return initial !== null && sameSelection(initial, latest.current);
    }, [latest]);
    return { requestPlaying, markInteraction, awaitingSelection };
}
