"use client";

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
    type RefObject,
} from "react";
import { useLatestRef } from "@/hooks/useLatestRef";
import type { StationBatchRequest, StationSourceMode } from "@/lib/api/station";
import {
    AudioControlsContext,
    useAudioControls,
} from "@/lib/audio-controls-context";
import { setPendingTrackStart } from "@/lib/audio/pendingTrackStart";
import {
    resolveQueueAdvance,
    type QueueAdvanceAction,
} from "@/lib/audio/queue-advance-policy";
import { useAudioState } from "@/lib/audio-state-context";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { isEpisodeQueueItem } from "@/lib/queue-item";
import { withStationRules } from "./stationControls";
import {
    showGroupRefusal,
    showStartFailure,
    showStationNotice,
    type StationNotice,
} from "./stationMessages";
import {
    buildStationRequest,
    dropUpcoming,
    dropRemoteStationSongs,
    rememberHeard,
    tagStationTracks,
} from "./stationQueue";
import type { StationRefillResult } from "./stationRefill";
import {
    createStationSession,
    ownsQueue,
    writeStationSession,
    type StationSession,
} from "./stationSession";
import { createTuningGate } from "./tuningGate";
import { useStationLoader } from "./useStationLoader";
import { applyPosition, useStationRefill } from "./useStationRefill";
import { useStationSession } from "./useStationSession";

/** What the station is doing. */
export type StationStatus = "off" | "starting" | "playing" | StationNotice;

/** Personal station state and actions. */
export interface StationContextType {
    status: StationStatus;
    /** Replace the queue with the station and play. */
    start: () => Promise<void>;
    /** Stop adding songs. The queue and playback stay as they are. */
    stop: () => void;
    /**
     * Announce a tuning edit, so that a start waits for it. Call the result
     * after `retune`, or when the edit is given up.
     */
    holdTuning: () => () => void;
    /** Apply saved tuning to the songs that did not play yet. */
    retune: (sources: StationSourceMode) => void;
}

const StationContext = createContext<StationContextType | undefined>(undefined);

/** The session, its loader and its refills for the mounted listener. */
function useStationEngine() {
    const player = useAudioState();
    const store = useStationSession(player.queue);
    const loader = useStationLoader();
    const [isStarting, setIsStarting] = useState(false);
    const [gate] = useState(createTuningGate);
    const refill = useStationRefill({ player, store, loader, isStarting });
    return { player, store, loader, refill, gate, isStarting, setIsStarting };
}

type StationEngine = ReturnType<typeof useStationEngine>;

/** Load the first batch with the tuning that is valid when it arrives. */
function useFirstBatch(
    { loader, gate }: StationEngine,
    retunesRef: RefObject<number>,
) {
    return useCallback(
        async (request: StationBatchRequest): Promise<StationRefillResult> => {
            const isWanted = loader.captureIntent();
            for (;;) {
                await gate.whenOpen();
                if (!isWanted()) return { kind: "stale" };
                const tuning = retunesRef.current;
                const result = await loader.load(request);
                if (!isWanted()) return { kind: "stale" };
                if (gate.isOpen() && tuning === retunesRef.current)
                    return result;
            }
        },
        [loader, gate, retunesRef],
    );
}

function useStationStart(engine: StationEngine, retunesRef: RefObject<number>) {
    const { player, store, refill, setIsStarting } = engine;
    const loadFirst = useFirstBatch(engine, retunesRef);
    const controls = useAudioControls();
    const latest = useLatestRef({ player, controls });
    const { resume } = refill;

    const loadAndPlay = useCallback(async () => {
        const heard = dropUpcoming(latest.current.player, () => true);
        const result = await loadFirst(buildStationRequest(heard));
        if (result.kind === "stale") return;
        if (result.kind === "failed") return showStartFailure(result.error);
        if (isListenTogetherActiveOrPending()) return showGroupRefusal();
        const { tracks } = result.batch;
        if (tracks.length === 0) return showStationNotice("exhausted");
        const session = createStationSession();
        latest.current.controls.playTracks(
            tagStationTracks(tracks, session.stationId),
            0,
        );
        resume();
        store.set(session);
    }, [latest, loadFirst, resume, store]);

    return useCallback(async () => {
        if (isListenTogetherActiveOrPending()) return showGroupRefusal();
        setIsStarting(true);
        try {
            await loadAndPlay();
        } finally {
            setIsStarting(false);
        }
    }, [loadAndPlay, setIsStarting]);
}

function useStationRetune(
    engine: StationEngine,
    retunesRef: RefObject<number>,
) {
    const { player, store, loader, refill } = engine;
    const latest = useLatestRef(player);
    const { resume } = refill;
    return useCallback(
        (sources: StationSourceMode) => {
            retunesRef.current += 1;
            const session = store.current();
            if (!session) return;
            loader.cancel();
            resume();
            const changed: StationSession = {
                ...session,
                tuningVersion: session.tuningVersion + 1,
                replacePending: true,
            };
            if (sources !== "LIBRARY") return store.set(changed);
            // Remote songs leave at once, even when the next request fails.
            // Played ones leave too, or a new shuffle would bring them back.
            const { position, heard } = dropRemoteStationSongs(
                latest.current,
                session.stationId,
            );
            applyPosition(latest.current, position);
            store.set({
                ...changed,
                heard: rememberHeard(session.heard, heard),
                isEmptied: !ownsQueue(position.queue, session),
            });
        },
        [latest, loader, resume, retunesRef, store],
    );
}

/**
 * A tiny library can put one song twice in a row. The player keeps a loaded
 * source, so tell it to play the second entry from the beginning.
 */
function usePrepareMove(engine: StationEngine) {
    const playerRef = useLatestRef(engine.player);
    return useCallback(
        (action: QueueAdvanceAction) => {
            const player = playerRef.current;
            // Repeat one restarts the song itself, without a new entry.
            if (player.repeatMode === "one") return;
            const target = resolveQueueAdvance({ ...player, action });
            if (target.kind !== "track") return;
            const item = player.queue[target.index];
            if (isEpisodeQueueItem(item) || !item.stationId) return;
            if (item.id !== player.currentTrack?.id) return;
            setPendingTrackStart(
                {
                    trackId: item.id,
                    playOccurrence: player.playOccurrence + 1,
                },
                0,
            );
        },
        [playerRef],
    );
}

/** Forget the stored session when the listener signs out. */
function useEndOnSignOut() {
    const storage = usePlaybackStorage();
    useEffect(
        () => () => {
            if (storage.isCurrent()) return;
            writeStationSession(storage.keys.STATION_SESSION, null);
        },
        [storage],
    );
}

/**
 * Runs the personal station of the signed-in listener. It also adjusts the
 * player actions of its children, so that replacing the queue ends the station.
 */
export function StationProvider({ children }: { children: ReactNode }) {
    const controls = useAudioControls();
    const engine = useStationEngine();
    const retunesRef = useRef(0);
    const start = useStationStart(engine, retunesRef);
    const retune = useStationRetune(engine, retunesRef);
    const prepareMove = usePrepareMove(engine);
    useEndOnSignOut();
    const { store, refill, gate, isStarting } = engine;
    const { session, current } = store;
    const { end, notice } = refill;

    const stationControls = useMemo(
        () =>
            withStationRules(controls, {
                isActive: () => current() !== null,
                end,
                prepareMove,
            }),
        [controls, current, end, prepareMove],
    );
    const running: StationStatus = session ? (notice ?? "playing") : "off";
    const status: StationStatus = isStarting ? "starting" : running;
    const value = useMemo(
        () => ({ status, start, stop: end, holdTuning: gate.hold, retune }),
        [status, start, end, gate, retune],
    );
    return (
        <StationContext.Provider value={value}>
            <AudioControlsContext.Provider value={stationControls}>
                {children}
            </AudioControlsContext.Provider>
        </StationContext.Provider>
    );
}

/** Read the personal station of the signed-in listener. */
export function useStation(): StationContextType {
    const context = useContext(StationContext);
    if (!context) {
        throw new Error("useStation must be used within StationProvider");
    }
    return context;
}
