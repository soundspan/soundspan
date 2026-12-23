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
import { useAudioState } from "@/lib/audio-state-context";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { withStationRules } from "./stationControls";
import {
    showConnectionNeeded,
    showGroupRefusal,
    showStartFailure,
    showStationNotice,
    type StationNotice,
} from "./stationMessages";
import {
    buildStationRequest,
    dropUpcoming,
    tagStationTracks,
} from "./stationQueue";
import type { StationRefillResult } from "./stationRefill";
import {
    createStationSession,
    followSources,
    writeStationSession,
} from "./stationSession";
import { createTuningGate } from "./tuningGate";
import { useAppliedSources } from "./useAppliedSources";
import { useNaturalEnd } from "./useNaturalEnd";
import { useStationLoader } from "./useStationLoader";
import { useStationRefill } from "./useStationRefill";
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
function useStationEngine(userId: string | undefined) {
    const player = useAudioState();
    const store = useStationSession(player.queue);
    const loader = useStationLoader();
    const [isStarting, setIsStarting] = useState(false);
    const [gate] = useState(createTuningGate);
    const applySources = useAppliedSources(userId);
    const controls = useAudioControls();
    const naturalEnd = useNaturalEnd(player, store.session, controls);
    const refill = useStationRefill({
        player,
        store,
        loader,
        isStarting,
        applySources,
        onSupplied: naturalEnd.supply,
    });
    return {
        player,
        store,
        loader,
        refill,
        gate,
        isStarting,
        setIsStarting,
        applySources,
        naturalEnd,
    };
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
    const { player, store, refill, setIsStarting, applySources } = engine;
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
        applySources(result.batch);
        const { tracks } = result.batch;
        if (tracks.length === 0) return showStationNotice("exhausted");
        const session = createStationSession();
        latest.current.controls.playTracks(
            tagStationTracks(tracks, session.stationId),
            0,
        );
        resume();
        store.set(followSources(session, result.batch));
    }, [latest, loadFirst, resume, store, applySources]);

    return useCallback(async () => {
        if (isListenTogetherActiveOrPending()) return showGroupRefusal();
        if (isServerUnreachable()) return showConnectionNeeded();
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
    const { store, loader, refill } = engine;
    const { resume } = refill;
    return useCallback(
        (sources: StationSourceMode) => {
            retunesRef.current += 1;
            const session = store.current();
            if (!session) return;
            loader.cancel();
            resume();
            store.set({
                ...session,
                tuningVersion: session.tuningVersion + 1,
                replacePending: true,
                isLocalOnly: sources === "LIBRARY",
            });
        },
        [loader, resume, retunesRef, store],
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
export function StationProvider({
    userId,
    children,
}: {
    userId?: string;
    children?: ReactNode;
}) {
    const controls = useAudioControls();
    const engine = useStationEngine(userId);
    const retunesRef = useRef(0);
    const start = useStationStart(engine, retunesRef);
    const retune = useStationRetune(engine, retunesRef);
    useEndOnSignOut();
    const { store, refill, gate, naturalEnd, isStarting } = engine;
    const { session, current } = store;
    const { end, notice } = refill;

    const stationControls = useMemo(
        () =>
            withStationRules(controls, {
                isActive: () => current() !== null,
                end,
                naturalEnd,
            }),
        [controls, current, end, naturalEnd],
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
