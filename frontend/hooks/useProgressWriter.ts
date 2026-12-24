import { useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { useLatestRef } from "./useLatestRef";
import { api } from "@/lib/api";
import type { Audiobook } from "@/lib/audio-state-context";
import {
    isIdleEpisodeSave,
    withListenedPosition,
} from "@/lib/audio/episode-resume";
import type { ListenedPosition } from "@/lib/audio/episodeListening";
import { ProgressWriter, type ProgressSave } from "@/lib/audio/progressWriter";
import { frontendLogger } from "@/lib/logger";
import { dispatchQueryEvent } from "@/lib/query-events";

interface BookState {
    playbackType: string | null;
    currentAudiobook: Audiobook | null;
    setCurrentAudiobook: React.Dispatch<React.SetStateAction<Audiobook | null>>;
    setPlaybackType: (type: null) => void;
}
interface PlaybackClock {
    setCurrentTime: (time: number) => void;
}

function resetActiveBook(id: string, state: BookState, clock: PlaybackClock) {
    if (state.playbackType !== "audiobook" || state.currentAudiobook?.id !== id)
        return;
    state.setCurrentAudiobook((book) => (book?.id === id ? null : book));
    state.setPlaybackType(null);
    clock.setCurrentTime(0);
}

function writeProgress(
    save: ProgressSave,
    signal: AbortSignal,
): Promise<unknown> {
    const { currentTime, duration, isFinished, id } = save;
    if (save.kind === "audiobook") {
        if (save.intent === "reset")
            return api.deleteAudiobookProgress(id, signal);
        return api.updateAudiobookProgress(
            id,
            currentTime,
            duration,
            isFinished,
            signal,
        );
    }
    const [show, episode] = id.split(":");
    return api.updatePodcastProgress(
        show,
        episode,
        currentTime,
        duration,
        isFinished,
        signal,
    );
}

function acknowledge(
    save: ProgressSave,
    state: BookState,
    clock: PlaybackClock,
) {
    if (save.intent === "reset") resetActiveBook(save.id, state, clock);
    else if (save.kind === "audiobook") {
        const { currentTime, duration, isFinished } = save;
        const progress = {
            currentTime,
            progress: duration > 0 ? (currentTime / duration) * 100 : 0,
            isFinished,
            lastPlayedAt: new Date(),
        };
        state.setCurrentAudiobook((book) =>
            book?.id === save.id ? { ...book, progress } : book,
        );
    }
    dispatchQueryEvent(`${save.kind}-progress-updated`);
}

function createWriter(saved: (save: ProgressSave) => void) {
    return new ProgressWriter({
        current: api.captureSession(),
        write: writeProgress,
        saved,
        failed: (kind) =>
            frontendLogger
                .child("Playback")
                .warn("Progress save failed", { kind }),
        now: Date.now,
        jitter: () => Math.floor(Math.random() * 250),
    });
}

/** Facts about episode saves that the player reports and asks for. */
export interface EpisodeSaves {
    /** Report real listening that is not saved yet, or null to forget it. */
    noteListened: (listened: ListenedPosition | null) => void;
    /** Last save the server accepted, or null while a newer one is unsaved. */
    acknowledged: (id: string) => ProgressSave | null | undefined;
}

/** Share one writer across the account's controls, seeks and engine events. */
export function useProgressWriter(state: BookState, clock: PlaybackClock) {
    const latest = useLatestRef({ state, clock });
    const saved = useCallback(
        (save: ProgressSave) => {
            acknowledge(save, latest.current.state, latest.current.clock);
        },
        [latest],
    );
    const writer = useRef<ProgressWriter | null>(null);
    const disposed = useRef(false);
    useLayoutEffect(() => {
        disposed.current = false;
        writer.current ??= createWriter(saved);
        return () => {
            disposed.current = true;
            writer.current?.dispose();
            writer.current = null;
        };
    }, [saved]);
    const listenedRef = useRef<ListenedPosition | null>(null);
    const episodes: EpisodeSaves = useMemo(
        () => ({
            noteListened: (listened) => {
                listenedRef.current = listened;
            },
            acknowledged: (id) =>
                writer.current?.acknowledged({ kind: "podcast", id }),
        }),
        [],
    );
    const submit = useCallback(
        (save: ProgressSave) => {
            // A seek moves the unsaved position with it.
            if (save.intent === "seek" && listenedRef.current?.id === save.id)
                listenedRef.current = {
                    id: save.id,
                    position: save.currentTime,
                };
            const listened = listenedRef.current;
            if (disposed.current || isIdleEpisodeSave(save, listened))
                return Promise.resolve(false);
            writer.current ??= createWriter(saved);
            const result = writer.current.submit(
                withListenedPosition(save, listened),
            );
            // A finish covers all of it. The pause that follows has nothing to add.
            if (save.isFinished && listened?.id === save.id)
                listenedRef.current = null;
            // Listening stays unsaved until the server accepts it. Playback after
            // this save reports a new object, which an answer must not clear.
            void result.then((accepted) => {
                const isCurrent = listened === listenedRef.current;
                if (accepted && isCurrent && listened?.id === save.id)
                    listenedRef.current = null;
            });
            return result;
        },
        [saved],
    );
    return [submit, episodes] as const;
}
