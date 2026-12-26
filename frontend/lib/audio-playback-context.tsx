"use client";

import {
    createContext,
    useContext,
    useState,
    useEffect,
    useLayoutEffect,
    useRef,
    useCallback,
    ReactNode,
    useMemo,
} from "react";
import { usePlaybackRestoration } from "@/hooks/usePlaybackRestoration";
import { useLastHeard } from "@/hooks/useLastHeard";
import { useServerUnreachable } from "@/hooks/useServerUnreachable";
import { useAudioState } from "./audio-state-context";
import { playbackStateMachine, type PlaybackState } from "./audio";
import { api } from "@/lib/api";
import {
    readMigratingStorageItem,
    writeMigratingStorageItem,
} from "@/lib/storage-migration";
import { PLAYBACK_PROGRESS_SAVE_INTERVAL_MS } from "@/lib/playback-state-cadence";
import { resolveMachinePlaybackIntent } from "@/lib/playback-intent";
import { isServerUnreachable } from "./deviceLibrary/connection";
import { notePlaybackIntent } from "@/lib/playback-intent-revision";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import { readPendingTrackStart } from "@/lib/audio/pendingTrackStart";
import { buildSavedQueueWindow } from "@/lib/audio/savedQueueWindow";
import { usePlaybackStorage } from "./playbackStorage";
import type { YouTubeMusicRoute } from "./audio-engine/audioPlaybackTrackPolicy";
import {
    readPersistedTrackPosition,
    saveTrackPosition,
} from "./persisted-playback-position";
import { clampNonNegativePlaybackTime } from "@/lib/audio-playback-normalization";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import {
    isPlaybackSelectionMatch,
    resolveTrackPersistenceEpoch,
    shouldAcceptEngineTimeUpdate,
    type ActivePlaybackSelection,
    type PlaybackPersistenceSnapshot,
} from "@/lib/audio-playback-persistence-guards";
import {
    isEngineTickDiscontinuity,
    shouldPublishClockTime,
} from "@/lib/audio-clock-policy";

/** Direct stream hints for the active load. The engine keeps the URL private. */
export interface PlaybackStreamProfile {
    mode: "direct";
    /** The track that this source belongs to. A new selection has none yet. */
    trackId: string;
    /** "device" is a saved copy. It plays without the server. */
    sourceType: "local" | "peer" | "tidal" | "ytmusic" | "device" | "unknown";
    codec: string | null;
    bitrateKbps: number | null;
    youtube?: YouTubeMusicRoute;
}

/** Composite playback state retained for backward-compatible consumers. */
export interface AudioPlaybackContextType {
    isPlaying: boolean;
    currentTime: number;
    duration: number;
    isBuffering: boolean;
    targetSeekPosition: number | null;
    canSeek: boolean;
    downloadProgress: number | null; // 0-100 for downloading, null for not downloading
    isSeekLocked: boolean; // True when a seek operation is in progress
    audioError: string | null; // Error message from state machine
    playbackState: PlaybackState; // Raw state machine state for advanced use
    streamProfile: PlaybackStreamProfile | null;
    setIsPlaying: (playing: boolean) => void;
    setCurrentTime: (time: number) => void;
    setCurrentTimeFromEngine: (
        time: number,
        invocationTrackId?: string | null,
    ) => void; // For timeupdate events - respects seek lock and active track guards
    setDuration: (duration: number) => void;
    setIsBuffering: (buffering: boolean) => void;
    setTargetSeekPosition: (position: number | null) => void;
    setCanSeek: (canSeek: boolean) => void;
    setDownloadProgress: (progress: number | null) => void;
    setStreamProfile: (profile: PlaybackStreamProfile | null) => void;
    lockSeek: (targetTime: number) => void; // Lock updates during seek
    unlockSeek: () => void; // Unlock after seek completes
    clearAudioError: () => void; // Clear the audio error state
}

/** Playback progress values that change on published clock ticks. */
export interface PlaybackProgressContextType {
    currentTime: number;
}

/** Playback status values and setters that do not depend on currentTime. */
export interface PlaybackStatusContextType {
    isPlaying: boolean;
    duration: number;
    isBuffering: boolean;
    targetSeekPosition: number | null;
    canSeek: boolean;
    downloadProgress: number | null;
    isSeekLocked: boolean;
    audioError: string | null;
    playbackState: PlaybackState;
    streamProfile: PlaybackStreamProfile | null;
    setIsPlaying: (playing: boolean) => void;
    /** Apply an engine notification without invalidating a pending listener restore. */
    setIsPlayingFromEngine: (playing: boolean) => void;
    setCurrentTime: (time: number) => void;
    setCurrentTimeFromEngine: (
        time: number,
        invocationTrackId?: string | null,
    ) => void;
    setDuration: (duration: number) => void;
    setIsBuffering: (buffering: boolean) => void;
    setTargetSeekPosition: (position: number | null) => void;
    setCanSeek: (canSeek: boolean) => void;
    setDownloadProgress: (progress: number | null) => void;
    setStreamProfile: (profile: PlaybackStreamProfile | null) => void;
    lockSeek: (targetTime: number) => void;
    unlockSeek: () => void;
    clearAudioError: () => void;
}

const PlaybackProgressContext = createContext<
    PlaybackProgressContextType | undefined
>(undefined);
const PlaybackStatusContext = createContext<
    PlaybackStatusContextType | undefined
>(undefined);

// ActivePlaybackSelection and PlaybackPersistenceSnapshot are imported from
// @/lib/audio-playback-persistence-guards

/**
 * Renders the AudioPlaybackProvider component.
 */
export function AudioPlaybackProvider({ children }: { children: ReactNode }) {
    const { keys: STORAGE_KEYS, isCurrent } = usePlaybackStorage();
    const state = useAudioState();
    const [isPlaying, setIsPlaying] = useState(() => {
        return (
            Boolean(state.playbackType) &&
            readMigratingStorageItem(STORAGE_KEYS.IS_PLAYING) === "true"
        );
    });
    // Registered before the save effects, which report its result.
    const secondsSinceHeard = useLastHeard(
        STORAGE_KEYS,
        state.queue,
        isPlaying,
    );
    const [currentTime, setCurrentTime] = useState(() => {
        if (!state.playbackType) return 0;
        if (state.playbackType === "track")
            return readPersistedTrackPosition(
                STORAGE_KEYS,
                state.currentTrack?.id ?? "",
            );
        const saved = Number(
            readMigratingStorageItem(STORAGE_KEYS.CURRENT_TIME),
        );
        return Number.isFinite(saved) && saved > 0 ? saved : 0;
    });
    const [duration, setDuration] = useState(0);
    const [isBuffering, setIsBuffering] = useState(false);
    const [targetSeekPosition, setTargetSeekPosition] = useState<number | null>(
        null,
    );
    const [canSeek, setCanSeek] = useState(true); // Default true for music, false for uncached podcasts
    const [downloadProgress, setDownloadProgress] = useState<number | null>(
        null,
    );
    const [audioError, setAudioError] = useState<string | null>(null);
    const [playbackState, setPlaybackState] = useState<PlaybackState>("IDLE");
    const [streamProfile, setStreamProfile] =
        useState<PlaybackStreamProfile | null>(null);
    const [isHydrated] = useState(() => typeof window !== "undefined");
    const lastSaveTimeRef = useRef<number>(0);
    const lastServerProgressSaveRef = useRef<number>(0);
    // Authoritative FULL-PRECISION clock. Written on every accepted engine tick
    // and by every discontinuity publish; read by server-progress persistence
    // (savePlaybackProgressToServer) and seek-target matching. This must NEVER be
    // regressed to the coarser published state value (roadmap F12 ref-sync trap).
    const currentTimeRef = useRef<number>(currentTime);
    // Last value published to React state, tracked at full precision so the
    // publish gate can compare display-second (Math.floor) boundaries without
    // reading the (intentionally stale, up-to-1s-behind) currentTime state.
    const lastPublishedTimeRef = useRef<number>(currentTime);
    const initialTrackId =
        state.playbackType === "track"
            ? (state.currentTrack?.id ?? null)
            : null;
    const lastTrackIdentityRef = useRef<{
        playbackType: "track" | "audiobook" | "podcast" | null;
        trackId: string | null;
    }>({
        playbackType: state.playbackType,
        trackId: initialTrackId,
    });
    const trackPersistenceEpochRef = useRef<number>(0);
    const [trackPersistenceEpoch, setTrackPersistenceEpoch] = useState(0);
    const activePlaybackSelectionRef = useRef<ActivePlaybackSelection>({
        playbackType: state.playbackType,
        trackId: initialTrackId,
        audiobookId: state.currentAudiobook?.id ?? null,
        podcastId: state.currentPodcast?.id ?? null,
        trackEpoch: 0,
    });
    const lastTrackResetEpochRef = useRef<number>(0);

    useLayoutEffect(() => {
        const activeTrackId =
            state.playbackType === "track"
                ? (state.currentTrack?.id ?? null)
                : null;
        const previousTrackIdentity = lastTrackIdentityRef.current;
        let nextTrackEpoch = trackPersistenceEpochRef.current;

        if (
            previousTrackIdentity.playbackType !== state.playbackType ||
            previousTrackIdentity.trackId !== activeTrackId
        ) {
            if (
                previousTrackIdentity.playbackType === "track" ||
                state.playbackType === "track"
            ) {
                nextTrackEpoch += 1;
                trackPersistenceEpochRef.current = nextTrackEpoch;
                setTrackPersistenceEpoch(nextTrackEpoch);
            }
            lastTrackIdentityRef.current = {
                playbackType: state.playbackType,
                trackId: activeTrackId,
            };
        }

        activePlaybackSelectionRef.current = {
            playbackType: state.playbackType,
            trackId: activeTrackId,
            audiobookId: state.currentAudiobook?.id ?? null,
            podcastId: state.currentPodcast?.id ?? null,
            trackEpoch: nextTrackEpoch,
        };
    }, [
        state.playbackType,
        state.currentTrack?.id,
        state.currentAudiobook?.id,
        state.currentPodcast?.id,
    ]);

    const isPersistenceSnapshotActive = useCallback(
        (snapshot: PlaybackPersistenceSnapshot): boolean => {
            return (
                isCurrent() &&
                isPlaybackSelectionMatch(
                    snapshot,
                    activePlaybackSelectionRef.current,
                )
            );
        },
        [isCurrent],
    );

    // Clear audio error
    const clearAudioError = useCallback(() => {
        setAudioError(null);
        // Also reset state machine if in error state
        if (playbackStateMachine.hasError) {
            playbackStateMachine.forceTransition("IDLE");
        }
    }, []);

    // Subscribe to state machine changes
    useEffect(() => {
        const unsubscribe = playbackStateMachine.subscribe((ctx) => {
            setPlaybackState(ctx.state);

            // Derive playback flags from state machine. Transitional states
            // preserve prior play intent to avoid pause/reload loops.
            const machineIsBuffering =
                ctx.state === "BUFFERING" ||
                ctx.state === "LOADING" ||
                ctx.state === "RECOVERING";

            setIsPlaying((prev) => {
                const nextIsPlaying = resolveMachinePlaybackIntent(
                    ctx.state,
                    prev,
                );
                return prev !== nextIsPlaying ? nextIsPlaying : prev;
            });
            setIsBuffering((prev) =>
                prev !== machineIsBuffering ? machineIsBuffering : prev,
            );

            // Update error state
            if (ctx.state === "ERROR" && ctx.error) {
                setAudioError(ctx.error);
            } else if (ctx.state !== "ERROR" && audioError) {
                // Clear error when leaving error state
                setAudioError(null);
            }
        });

        return unsubscribe;
    }, [audioError]);

    const {
        requestPlaying,
        markInteraction,
        awaitingSelection,
        keptSelections,
    } = usePlaybackRestoration(state, setIsPlaying);

    // Seek lock state - prevents stale timeupdate events from overwriting optimistic UI updates
    const [isSeekLocked, setIsSeekLocked] = useState(false);
    const seekTargetRef = useRef<number | null>(null);
    const seekLockTimeoutRef = useRef<NodeJS.Timeout | null>(null);

    // Lock the seek state - ignores timeupdate events until audio catches up or timeout
    const lockSeek = useCallback(
        (targetTime: number) => {
            markInteraction();
            notePlaybackIntent();
            setIsSeekLocked(true);
            seekTargetRef.current = targetTime;

            // Clear any existing timeout
            if (seekLockTimeoutRef.current) {
                clearTimeout(seekLockTimeoutRef.current);
            }

            // Auto-unlock after 500ms as a safety measure
            seekLockTimeoutRef.current = setTimeout(() => {
                setIsSeekLocked(false);
                seekTargetRef.current = null;
                seekLockTimeoutRef.current = null;
            }, 500);
        },
        [markInteraction],
    );

    // Unlock the seek state
    const unlockSeek = useCallback(() => {
        setIsSeekLocked(false);
        seekTargetRef.current = null;
        if (seekLockTimeoutRef.current) {
            clearTimeout(seekLockTimeoutRef.current);
            seekLockTimeoutRef.current = null;
        }
    }, []);

    // publishCurrentTime - the discontinuity clock setter exposed to the rest of
    // the app (seek, updateCurrentTime, track-start / resume in the controls
    // context and orchestrator). It writes the full-precision ref FIRST (so a
    // concurrent progress save reads the correct value) and then publishes to
    // state. Every non-engine setCurrentTime call is a discontinuity, so these
    // always publish. This replaces the removed state->ref sync effect for all
    // external callers (roadmap F12 ref-sync trap).
    const publishCurrentTime = useCallback((time: number) => {
        currentTimeRef.current = time;
        lastPublishedTimeRef.current = time;
        setCurrentTime(time);
    }, []);

    // setCurrentTimeFromEngine - for timeupdate events from Howler (4x/sec).
    // Three ORDERED stages (order is correctness-critical, roadmap F12):
    //   (i)  guard on RAW engine time — a rejected tick writes NEITHER ref NOR
    //        state (prevents seek-lock flap and post-track-change stale writes);
    //   (ii) any non-rejected tick (accept OR unlock-accept) updates the
    //        full-precision ref unconditionally;
    //   (iii) publish to state only when the displayed second changes, or when a
    //        discontinuity (seek unlock) forces it — quantizing the 4Hz clock to
    //        ~1Hz of setState churn while keeping the ref continuously fresh.
    const setCurrentTimeFromEngine = useCallback(
        (time: number, invocationTrackId: string | null = null) => {
            // Stage (i): reject on RAW time before any write.
            const decision = shouldAcceptEngineTimeUpdate(
                invocationTrackId,
                activePlaybackSelectionRef.current,
                { isSeekLocked, seekTarget: seekTargetRef.current },
                time,
            );
            if (decision === "reject") {
                return;
            }
            if (decision === "unlock-accept") {
                setIsSeekLocked(false);
                seekTargetRef.current = null;
                if (seekLockTimeoutRef.current) {
                    clearTimeout(seekLockTimeoutRef.current);
                    seekLockTimeoutRef.current = null;
                }
            }
            // Stage (ii): full-precision ref tracks every accepted tick.
            currentTimeRef.current = time;
            // Stage (iii): gated state publish (display-second granularity).
            if (
                shouldPublishClockTime({
                    time,
                    lastPublishedTime: lastPublishedTimeRef.current,
                    forcePublish: isEngineTickDiscontinuity(decision),
                })
            ) {
                lastPublishedTimeRef.current = time;
                setCurrentTime(time);
            }
        },
        [isSeekLocked],
    );

    // currentTime and isHydrated are initialized via lazy useState from localStorage.
    // NOTE: the former `currentTimeRef.current = currentTime` sync effect was
    // removed — it clobbered the fresh full-precision ref with the quantized
    // (up-to-1s-stale) published state. The ref is now written directly at every
    // authoritative point instead: init, accepted engine ticks (stage ii),
    // publishCurrentTime (all discontinuity/external setters), and the
    // track-change reset below.

    useEffect(() => {
        if (!isHydrated || typeof window === "undefined") return;
        try {
            writeMigratingStorageItem(
                STORAGE_KEYS.IS_PLAYING,
                isPlaying ? "true" : "false",
            );
        } catch {
            // Ignore storage failures (private mode/quota/etc.)
        }
    }, [isHydrated, isPlaying, STORAGE_KEYS]);

    // Sync currentTime from audiobook/podcast progress when not playing.
    useEffect(() => {
        if (!isHydrated || isPlaying) {
            return;
        }

        const audiobookProgress =
            state.playbackType === "audiobook"
                ? state.currentAudiobook?.progress?.currentTime
                : null;
        if (audiobookProgress) {
            // Discontinuity (resume-from-restore): publishCurrentTime forces the
            // publish AND keeps the full-precision ref in sync (React bails out of
            // the state update when the value is unchanged).
            publishCurrentTime(audiobookProgress);
            return;
        }

        const podcastProgress =
            state.playbackType === "podcast"
                ? state.currentPodcast?.progress?.currentTime
                : null;
        if (podcastProgress) {
            publishCurrentTime(podcastProgress);
        }
    }, [
        isHydrated,
        isPlaying,
        state.playbackType,
        state.currentAudiobook?.progress?.currentTime,
        state.currentPodcast?.progress?.currentTime,
        publishCurrentTime,
    ]);

    // Cleanup seek lock timeout on unmount
    useEffect(() => {
        return () => {
            if (seekLockTimeoutRef.current) {
                clearTimeout(seekLockTimeoutRef.current);
            }
        };
    }, []);

    // On first hydration, the server may have just supplied this track's position.
    // Explicit selections reset their track to zero before changing the queue.
    useEffect(() => {
        if (!isHydrated || typeof window === "undefined") return;
        if (state.playbackType !== "track" || !state.currentTrack?.id) return;

        const currentTrackEpoch = resolveTrackPersistenceEpoch(
            trackPersistenceEpoch,
            trackPersistenceEpochRef.current,
        );
        if (currentTrackEpoch === lastTrackResetEpochRef.current) return;
        lastTrackResetEpochRef.current = currentTrackEpoch;
        const continuedAt = readPendingTrackStart({
            trackId: state.currentTrack.id,
            playOccurrence: state.playOccurrence,
        });
        const resume =
            continuedAt ??
            (currentTrackEpoch === 1
                ? readPersistedTrackPosition(
                      STORAGE_KEYS,
                      state.currentTrack.id,
                  )
                : 0);
        publishCurrentTime(resume);
        lastSaveTimeRef.current = 0;
        saveTrackPosition(STORAGE_KEYS, state.currentTrack.id, resume);
    }, [
        STORAGE_KEYS,
        publishCurrentTime,
        isHydrated,
        state.playbackType,
        state.currentTrack?.id,
        state.playOccurrence,
        trackPersistenceEpoch,
    ]);

    // Save currentTime to localStorage (throttled to avoid excessive writes)
    useEffect(() => {
        if (!isHydrated || typeof window === "undefined") return;
        const invocationTrackId =
            state.playbackType === "track"
                ? (state.currentTrack?.id ?? null)
                : null;
        const invocationTrackEpoch = resolveTrackPersistenceEpoch(
            trackPersistenceEpoch,
            trackPersistenceEpochRef.current,
        );
        const activeSelection = activePlaybackSelectionRef.current;
        if (state.playbackType === "track") {
            if (
                !invocationTrackId ||
                activeSelection.playbackType !== "track" ||
                activeSelection.trackId !== invocationTrackId ||
                activeSelection.trackEpoch !== invocationTrackEpoch
            ) {
                return;
            }
        }

        // Pausing or seeking a paused track must survive an immediate reload.
        const now = Date.now();
        const pausedTrack = invocationTrackId && !isPlaying;
        if (!pausedTrack && now - lastSaveTimeRef.current < 5000) return;

        lastSaveTimeRef.current = now;
        // The ref keeps the full engine precision between display updates.
        if (invocationTrackId)
            saveTrackPosition(
                STORAGE_KEYS,
                invocationTrackId,
                currentTimeRef.current,
            );
        else
            writeMigratingStorageItem(
                STORAGE_KEYS.CURRENT_TIME,
                String(currentTimeRef.current),
            );
    }, [
        STORAGE_KEYS,
        isPlaying,
        currentTime,
        isHydrated,
        state.playbackType,
        state.currentTrack?.id,
        trackPersistenceEpoch,
    ]);

    // Ref for reading audio state inside the stable savePlaybackProgressToServer callback.
    const audioStateRef = useRef(state);
    useEffect(() => {
        audioStateRef.current = state;
    }, [state]);
    const progressSaveInFlightRef = useRef(false);
    const forcedSaveQueuedRef = useRef(false);
    const latestSaveRef = useRef<(force?: boolean) => Promise<void>>(
        async () => {},
    );

    const savePlaybackProgressToServer = useCallback(
        async (force = false) => {
            if (!isHydrated || !state.playbackType) return;
            // The queue stays in this browser and wins after a reconnect.
            if (isServerUnreachable()) return;
            if (progressSaveInFlightRef.current) {
                // A pause or page exit must not be lost behind a slow save.
                forcedSaveQueuedRef.current ||= force;
                return;
            }
            if (awaitingSelection()) return;

            const invocationSnapshot: PlaybackPersistenceSnapshot = {
                playbackType: state.playbackType,
                trackId: state.currentTrack?.id ?? null,
                audiobookId: state.currentAudiobook?.id ?? null,
                podcastId: state.currentPodcast?.id ?? null,
                trackEpoch: resolveTrackPersistenceEpoch(
                    trackPersistenceEpoch,
                    trackPersistenceEpochRef.current,
                ),
            };
            if (
                invocationSnapshot.playbackType === "track" &&
                !invocationSnapshot.trackId
            ) {
                return;
            }
            if (!isPersistenceSnapshotActive(invocationSnapshot)) return;

            const now = Date.now();
            if (
                !force &&
                now - lastServerProgressSaveRef.current <
                    PLAYBACK_PROGRESS_SAVE_INTERVAL_MS
            ) {
                return;
            }

            // Read queue/currentIndex/isShuffle from ref for stable callback identity
            const currentAudioState = audioStateRef.current;
            const savedQueue = buildSavedQueueWindow(currentAudioState);
            const hasConsistentQueuePosition =
                invocationSnapshot.playbackType !== "track" ||
                savedQueue.queue[savedQueue.currentIndex]?.id ===
                    invocationSnapshot.trackId;
            const queuePositionPayload = hasConsistentQueuePosition
                ? savedQueue
                : {};

            progressSaveInFlightRef.current = true;
            try {
                if (!isPersistenceSnapshotActive(invocationSnapshot)) return;
                await api.savePlaybackState({
                    playbackType: invocationSnapshot.playbackType,
                    trackId: invocationSnapshot.trackId ?? undefined,
                    audiobookId: invocationSnapshot.audiobookId ?? undefined,
                    podcastId: invocationSnapshot.podcastId ?? undefined,
                    ...queuePositionPayload,
                    isShuffle: currentAudioState.isShuffle,
                    isPlaying,
                    lastHeardAgoSeconds: secondsSinceHeard(),
                    // Other devices are not offered a queue the group owns.
                    ...(isListenTogetherActiveOrPending()
                        ? { listenTogether: true }
                        : {}),
                    currentTime: clampNonNegativePlaybackTime(
                        currentTimeRef.current,
                    ),
                });
                if (!isPersistenceSnapshotActive(invocationSnapshot)) return;
                lastServerProgressSaveRef.current = now;
                writeMigratingStorageItem(
                    STORAGE_KEYS.LAST_PLAYBACK_STATE_SAVE_AT,
                    now.toString(),
                );
            } catch (err) {
                // Ignore auth/state sync failures to avoid disrupting playback.
                if (
                    err instanceof Error &&
                    err.message !== "Not authenticated"
                ) {
                    sharedFrontendLogger.warn(
                        "[AudioPlayback] Failed to save playback progress:",
                        err,
                    );
                }
            } finally {
                progressSaveInFlightRef.current = false;
                if (forcedSaveQueuedRef.current) {
                    forcedSaveQueuedRef.current = false;
                    void latestSaveRef.current(true);
                }
            }
        },
        [
            isHydrated,
            state.playbackType,
            state.currentTrack?.id,
            state.currentAudiobook?.id,
            state.currentPodcast?.id,
            isPlaying,
            trackPersistenceEpoch,
            isPersistenceSnapshotActive,
            awaitingSelection,
            secondsSinceHeard,
            STORAGE_KEYS,
        ],
    );

    useEffect(() => {
        latestSaveRef.current = savePlaybackProgressToServer;
    }, [savePlaybackProgressToServer]);

    // Persist playback position periodically while playing.
    useEffect(() => {
        if (!isHydrated || !isPlaying || !state.playbackType) return;

        const intervalId = window.setInterval(() => {
            void savePlaybackProgressToServer(false);
        }, PLAYBACK_PROGRESS_SAVE_INTERVAL_MS);

        return () => window.clearInterval(intervalId);
    }, [
        isHydrated,
        isPlaying,
        state.playbackType,
        savePlaybackProgressToServer,
    ]);

    // Persist immediately when paused/stopped on a selected item. A save during
    // the startup read is skipped, so a kept selection has to run this again.
    useEffect(() => {
        if (!isHydrated || !state.playbackType) return;
        if (isPlaying) return;
        void savePlaybackProgressToServer(true);
    }, [
        isHydrated,
        state.playbackType,
        isPlaying,
        savePlaybackProgressToServer,
        keptSelections,
    ]);

    // The server missed everything that was played while it was unreachable.
    const isUnreachable = useServerUnreachable();
    const wasUnreachableRef = useRef(isUnreachable);
    useEffect(() => {
        const isReconnect = wasUnreachableRef.current && !isUnreachable;
        wasUnreachableRef.current = isUnreachable;
        if (isReconnect) void latestSaveRef.current(true);
    }, [isUnreachable]);

    // Best-effort persistence on tab close/navigation.
    useEffect(() => {
        if (!isHydrated) return;
        const handlePageHide = () => {
            void savePlaybackProgressToServer(true);
        };
        window.addEventListener("pagehide", handlePageHide);
        return () => {
            window.removeEventListener("pagehide", handlePageHide);
        };
    }, [isHydrated, savePlaybackProgressToServer]);

    const progressValue = useMemo(() => ({ currentTime }), [currentTime]);

    // Memoize to prevent re-renders when values haven't changed
    const statusValue = useMemo(
        () => ({
            isPlaying,
            duration,
            isBuffering,
            targetSeekPosition,
            canSeek,
            downloadProgress,
            isSeekLocked,
            audioError,
            playbackState,
            streamProfile,
            setIsPlaying: requestPlaying,
            setIsPlayingFromEngine: setIsPlaying,
            // Exposed under the stable public name; routes every external setter
            // through the ref-syncing full-precision publisher (roadmap F12).
            setCurrentTime: publishCurrentTime,
            setCurrentTimeFromEngine,
            setDuration,
            setIsBuffering,
            setTargetSeekPosition,
            setCanSeek,
            setDownloadProgress,
            setStreamProfile,
            lockSeek,
            unlockSeek,
            clearAudioError,
        }),
        [
            isPlaying,
            duration,
            isBuffering,
            targetSeekPosition,
            canSeek,
            downloadProgress,
            isSeekLocked,
            audioError,
            playbackState,
            streamProfile,
            requestPlaying,
            publishCurrentTime,
            setCurrentTimeFromEngine,
            lockSeek,
            unlockSeek,
            clearAudioError,
        ],
    );

    return (
        <PlaybackStatusContext.Provider value={statusValue}>
            <PlaybackProgressContext.Provider value={progressValue}>
                {children}
            </PlaybackProgressContext.Provider>
        </PlaybackStatusContext.Provider>
    );
}

/**
 * Reads playback status and playback setter state.
 */
export function usePlaybackStatus(): PlaybackStatusContextType {
    const context = useContext(PlaybackStatusContext);
    if (!context) {
        throw new Error(
            "usePlaybackStatus must be used within AudioPlaybackProvider",
        );
    }
    return context;
}

/**
 * Reads the current playback progress.
 */
export function usePlaybackProgress(): PlaybackProgressContextType {
    const context = useContext(PlaybackProgressContext);
    if (!context) {
        throw new Error(
            "usePlaybackProgress must be used within AudioPlaybackProvider",
        );
    }
    return context;
}
