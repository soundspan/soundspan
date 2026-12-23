"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { useAudioState } from "@/lib/audio-state-context";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import type { TrackQueueItem } from "@/lib/queue-item";
import { showStationNotice, type StationNotice } from "./stationMessages";
import {
    appendShuffleIndices,
    buildStationRequest,
    dropUpcoming,
    isRunningLow,
    isStationItem,
    rememberHeard,
    tagStationTracks,
    trimPlayedSongs,
    type QueuePosition,
} from "./stationQueue";
import { ownsQueue, type StationSession } from "./stationSession";
import type { StationLoader } from "./useStationLoader";
import type { StationSessionStore } from "./useStationSession";

type Player = ReturnType<typeof useAudioState>;

/** Write an edited queue. The playing song and the play state stay as they are. */
export function applyPosition(player: Player, position: QueuePosition): void {
    player.setQueue(position.queue);
    player.setCurrentIndex(position.currentIndex);
    if (player.isShuffle) player.setShuffleIndices(position.shuffleIndices);
}

/** Append songs behind everything the queue holds when the update runs. */
function appendTracks(player: Player, tracks: TrackQueueItem[]): void {
    player.setQueue((queue) => [...queue, ...tracks]);
    if (!player.isShuffle) return;
    player.setShuffleIndices((indices) =>
        appendShuffleIndices(indices, tracks.length),
    );
}

const withoutPlanned = (position: QueuePosition, session: StationSession) =>
    dropUpcoming(position, (item) => isStationItem(item, session.stationId));

/** Put new songs in place of the ones that follow the previous tuning. */
function replacePlanned(
    player: Player,
    session: StationSession,
    tracks: TrackQueueItem[],
): void {
    const kept = withoutPlanned(player, session);
    applyPosition(player, {
        ...kept,
        queue: [...kept.queue, ...tracks],
        shuffleIndices: appendShuffleIndices(
            kept.shuffleIndices,
            tracks.length,
        ),
    });
}

/** Changes when playback moves to another queue entry. */
const advanceKey = ({ queue, currentIndex }: QueuePosition): string =>
    `${currentIndex}:${queue[currentIndex]?.id ?? ""}`;

/** Why the station waits, and until which queue entry. */
function useRefillPause() {
    const [notice, setNotice] = useState<StationNotice | null>(null);
    const shown = useRef<StationNotice | null>(null);
    const pausedAt = useRef<string | null>(null);
    const clear = useCallback(() => {
        shown.current = null;
        pausedAt.current = null;
        setNotice(null);
    }, []);
    const pause = useCallback((reason: StationNotice, at: string) => {
        if (shown.current !== reason) showStationNotice(reason);
        shown.current = reason;
        pausedAt.current = at;
        setNotice(reason);
    }, []);
    const isPausedAt = useCallback((at: string) => pausedAt.current === at, []);
    return useMemo(
        () => ({ notice, clear, pause, isPausedAt }),
        [notice, clear, pause, isPausedAt],
    );
}

/** Inputs for {@link useStationRefill}. */
interface StationRefillOptions {
    player: Player;
    store: StationSessionStore;
    loader: StationLoader;
    /** A start is loading, so its request must not be replaced. */
    isStarting: boolean;
}

function useLoadMore(
    { player, store, loader }: StationRefillOptions,
    refillPause: ReturnType<typeof useRefillPause>,
) {
    const latest = useLatestRef(player);
    return useCallback(async () => {
        const session = store.current();
        if (!session) return;
        const position = session.replacePending
            ? withoutPlanned(latest.current, session)
            : latest.current;
        const result = await loader.load(
            buildStationRequest(position, session.heard),
        );
        if (result.kind === "stale" || isListenTogetherActiveOrPending())
            return;
        const live = latest.current;
        // The queue can be trimmed during the request.
        const running = store.current() ?? session;
        if (result.kind === "failed") {
            refillPause.pause("failed", advanceKey(live));
            return;
        }
        const { tracks } = result.batch;
        const tagged = tagStationTracks(tracks, session.stationId);
        if (session.replacePending) {
            replacePlanned(live, session, tagged);
            store.set({
                ...running,
                replacePending: false,
                isEmptied: running.isEmptied && tagged.length === 0,
            });
        } else if (tagged.length > 0) {
            appendTracks(live, tagged);
            if (running.isEmptied) store.set({ ...running, isEmptied: false });
        }
        if (tagged.length > 0) refillPause.clear();
        else refillPause.pause("exhausted", advanceKey(live));
    }, [store, loader, latest, refillPause]);
}

/** Keep songs coming while a station runs, and end it when its queue is gone. */
export function useStationRefill(options: StationRefillOptions) {
    const { player, store, loader, isStarting } = options;
    const refillPause = useRefillPause();
    const loadMore = useLoadMore(options, refillPause);
    const end = useCallback(() => {
        loader.cancel();
        refillPause.clear();
        if (store.current()) store.set(null);
    }, [loader, refillPause, store]);
    const { session } = store;

    useEffect(() => {
        if (!session) return;
        // A restored queue, spoken audio, Match Vibe or a group took over.
        if (
            player.playbackType === "podcast" ||
            player.playbackType === "audiobook" ||
            player.vibeMode ||
            !ownsQueue(player.queue, session) ||
            isListenTogetherActiveOrPending()
        ) {
            end();
            return;
        }
        const trimmed = trimPlayedSongs(player, session.stationId);
        if (trimmed.heard.length > 0) {
            applyPosition(player, trimmed.position);
            store.set({
                ...session,
                heard: rememberHeard(session.heard, trimmed.heard),
            });
            return;
        }
        const isWaiting =
            isStarting ||
            loader.isBusy() ||
            refillPause.isPausedAt(advanceKey(player));
        if (isWaiting) return;
        if (session.replacePending || isRunningLow(player)) void loadMore();
    }, [
        session,
        store,
        player,
        isStarting,
        loader,
        refillPause,
        loadMore,
        end,
    ]);

    return useMemo(
        () => ({ notice: refillPause.notice, end, resume: refillPause.clear }),
        [refillPause, end],
    );
}
