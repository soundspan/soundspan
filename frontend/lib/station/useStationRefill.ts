"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { useAudioState } from "@/lib/audio-state-context";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import type { TrackQueueItem } from "@/lib/queue-item";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import { showStationNotice, type StationNotice } from "./stationMessages";
import {
    appendShuffleIndices,
    buildStationRequest,
    dropUpcoming,
    isRunningLow,
    isStationItem,
    tagStationTracks,
    type QueuePosition,
} from "./stationQueue";
import {
    followSources,
    keepableTracks,
    ownsQueue,
    tidyStationQueue,
    type StationSession,
} from "./stationSession";
import { isPermanent } from "./stationRefill";
import type { ApplySources } from "./useAppliedSources";
import type { StationLoader } from "./useStationLoader";
import type { StationSessionStore } from "./useStationSession";

type Player = ReturnType<typeof useAudioState>;

/** Write an edited queue. The playing song and the play state stay as they are. */
function applyPosition(player: Player, position: QueuePosition): void {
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

/** Why the station waits. It waits until another queue entry starts. */
function useRefillPause() {
    const [notice, setNotice] = useState<StationNotice | null>(null);
    const shown = useRef<StationNotice | null>(null);
    const pausedAt = useRef<number | null>(null);
    /** A lost connection caused the pause, so a reconnect can end it. */
    const isConnectionLoss = useRef(false);
    const clear = useCallback(() => {
        shown.current = null;
        pausedAt.current = null;
        isConnectionLoss.current = false;
        setNotice(null);
    }, []);
    const pause = useCallback(
        (reason: StationNotice, at: number, wasConnectionLost = false) => {
            if (shown.current !== reason) showStationNotice(reason);
            shown.current = reason;
            pausedAt.current = at;
            isConnectionLoss.current = wasConnectionLost;
            setNotice(reason);
        },
        [],
    );
    const clearConnectionLoss = useCallback(() => {
        if (isConnectionLoss.current) clear();
    }, [clear]);
    const isPausedAt = useCallback((at: number) => pausedAt.current === at, []);
    return useMemo(
        () => ({ notice, clear, clearConnectionLoss, pause, isPausedAt }),
        [notice, clear, clearConnectionLoss, pause, isPausedAt],
    );
}

/** Inputs for {@link useStationRefill}. */
interface StationRefillOptions {
    player: Player;
    store: StationSessionStore;
    loader: StationLoader;
    /** A start is loading, so its request must not be replaced. */
    isStarting: boolean;
    applySources: ApplySources;
    /** Tells a player that ran out of songs to go on. */
    onSupplied: () => void;
}

function useLoadMore(
    { player, store, loader, applySources, onSupplied }: StationRefillOptions,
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
        if (result.kind === "failed") {
            refillPause.pause(
                "failed",
                live.playOccurrence,
                !isPermanent(result.error),
            );
            return;
        }
        const { batch } = result;
        applySources(batch);
        // The queue can be trimmed during the request.
        const running = followSources(store.current() ?? session, batch);
        const tracks = keepableTracks(running, batch);
        const isEmpty = tracks.length === 0;
        // Songs that would leave the queue again must not ask for more at once.
        if (isEmpty && !batch.exhausted) {
            store.set(running);
            refillPause.pause("failed", live.playOccurrence);
            return;
        }
        const tagged = tagStationTracks(tracks, session.stationId);
        if (session.replacePending) replacePlanned(live, session, tagged);
        else if (!isEmpty) appendTracks(live, tagged);
        store.set({
            ...running,
            replacePending: false,
            isEmptied: running.isEmptied && isEmpty,
        });
        if (isEmpty) refillPause.pause("exhausted", live.playOccurrence);
        else {
            refillPause.clear();
            onSupplied();
        }
    }, [store, loader, latest, refillPause, applySources, onSupplied]);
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
    const isUnreachable = useServerUnreachable();
    const { clearConnectionLoss } = refillPause;

    // Runs before the refill below, which then sees no pause.
    useEffect(() => {
        if (!isUnreachable) clearConnectionLoss();
    }, [isUnreachable, clearConnectionLoss]);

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
        const tidied = tidyStationQueue(player, session);
        if (tidied) {
            applyPosition(player, tidied.position);
            store.set(tidied.session);
            return;
        }
        // Without a server the queue plays out. A reconnect runs this again.
        const isWaiting =
            isUnreachable ||
            isStarting ||
            loader.isBusy() ||
            refillPause.isPausedAt(player.playOccurrence);
        if (isWaiting) return;
        if (session.replacePending || isRunningLow(player)) void loadMore();
    }, [
        session,
        store,
        player,
        isUnreachable,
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
