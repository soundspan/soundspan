"use client";

import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
/**
 * Listen Together context — the bridge between server-authoritative group
 * state (via Socket.IO) and the local audio player.
 *
 * Key principles:
 *  1. NEVER modifies the audio context source files.
 *  2. Drives the local player exclusively via the public API of the
 *     audio-state, audio-playback, and audio-controls contexts.
 *  3. The group has its own server-authoritative queue — completely
 *     independent from the user's normal local queue.
 *  4. Joins mid-playback are seamless: new member gets a snapshot and
 *     catches up; existing members are unaffected.
 *  5. Uses a monotonic stateVersion to prevent echo loops (instead of
 *     the fragile isApplyingRemoteState flag from pass-2).
 */

import {
    createContext,
    startTransition,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type RefObject,
    type ReactNode,
} from "react";
import { toast } from "sonner";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth-context";
import { useAudioState } from "@/lib/audio-state-context";
import { isEpisodeQueueItem } from "@/lib/queue-item";
import { useAudioControls } from "@/lib/audio-controls-context";
import { createRuntimeAudioEngine } from "@/lib/audio-engine";
import {
    applyGroupMemberPresence,
    getServerClockOffsetMs,
    listenTogetherSocket,
    type GroupSnapshot,
    type PlaybackDelta,
    type QueueDelta,
    type QueueTrackInput,
    type AvailabilityItem,
    type GroupAvailabilityEvent,
    type WaitingEvent,
    type PlayAtEvent,
} from "@/lib/listen-together-socket";
import {
    canIssueListenTogetherHostPlaybackCommand,
    computeCompensatedTargetMs,
    isStaleGroupEvent,
    resolveFollowerSeekTarget,
    resolveReconnectSeekTarget,
} from "@/lib/listenTogetherPlaybackSync";
import {
    enqueueLatestListenTogetherHostTrackOperation,
    getListenTogetherOptimisticTrackSelectionPolicy,
    getListenTogetherSessionSnapshot,
    isTerminalListenTogetherMembershipError,
    requestListenTogetherGroupResync,
    setListenTogetherMembershipPending,
    setListenTogetherSessionSnapshot,
} from "@/lib/listen-together-session";
import { resolveListenTogetherNavigationIndex } from "@/lib/listen-together-navigation";
import {
    extractQueueTrackInputs,
    ListenTogetherMembershipOrdering,
    ListenTogetherResyncOwnership,
    resolveListenTogetherMembershipPendingState,
    scheduleGenerationScopedListenTogetherResync,
    toLocalTrack,
} from "@/lib/listenTogetherContextState";
export {
    resolveListenTogetherMembershipPendingState,
    resolveListenTogetherReadyReportRecoveryAction,
    type ListenTogetherMembershipPendingOperation,
    type ListenTogetherReadyReportRecoveryAction,
} from "@/lib/listenTogetherContextState";
import {
    ListenTogetherReadyReportRunner,
    LT_READY_REPORT_MAX_WAIT_MS,
    type ReadyReportTarget,
} from "@/lib/listenTogetherReadyReportRunner";
import {
    useListenTogetherConnection,
    type SocketRouteStatus,
} from "@/hooks/useListenTogetherConnection";
import { useLatestRef } from "@/hooks/useLatestRef";
import {
    isPlaybackAutoRestartSuppressed,
    markRemoteTrackChange as markTrackChange,
    writePlaybackAdvanceOrigin as writeOrigin,
} from "@/lib/audio-engine/playbackAdvanceOrigin";
import {
    resumeGroupForRole,
    resumeListenTogetherPlayback,
} from "@/lib/audio-engine/listenTogetherPlaybackResume";
const playbackEngine = createRuntimeAudioEngine();
const log = sharedFrontendLogger.child("ListenTogetherContext");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CreateGroupOptions {
    name?: string;
    visibility?: "public" | "private";
    useCurrentQueue?: boolean;
}

interface ListenTogetherContextType {
    /** Current group state (null when not in a group). */
    activeGroup: GroupSnapshot | null;
    /** Is the user currently in a group? */
    isInGroup: boolean;
    /** Is the user the host? */
    isHost: boolean;
    /** Can the current user control playback? (host only) */
    canControl: boolean;
    /** Can the current user edit the Listen Together queue? */
    canEditQueue: boolean;
    /** Is the initial group fetch still loading? */
    isLoading: boolean;
    /** Is Socket.IO connected? */
    isConnected: boolean;
    /** Has the socket connected at least once? (Used to avoid premature "Reconnecting" flash.) */
    hasConnectedOnce: boolean;
    /** Current reconnect attempt count while disconnected (0 when connected). */
    reconnectAttempt: number;
    /** Last error message. */
    error: string | null;
    /** Socket route preflight status for Listen Together websocket path. */
    socketRouteStatus: SocketRouteStatus;
    /** Human-readable route validation failure message (if any). */
    socketRouteError: string | null;
    /** True when socket route preflight has passed. */
    canUseListenTogether: boolean;

    // Actions (cold path — REST)
    createGroup: (
        options?: CreateGroupOptions,
    ) => Promise<GroupSnapshot | null>;
    joinGroup: (joinCode: string) => Promise<GroupSnapshot | null>;
    leaveGroup: () => Promise<void>;
    clearError: () => void;
    recheckSocketRoute: () => Promise<boolean>;

    // Actions (hot path — Socket.IO, forwarded through context for convenience)
    syncPlay: () => void;
    syncPause: () => void;
    syncSeek: (positionMs: number) => void;
    syncNext: () => void;
    syncPrevious: () => void;
    syncSetTrack: (index: number) => void;
    syncAddToQueue: (tracks: QueueTrackInput[]) => void;
    syncRemoveFromQueue: (index: number) => void;
    syncClearQueue: () => void;
    trackAvailability: Map<number, AvailabilityItem>;
}

const ListenTogetherContext = createContext<
    ListenTogetherContextType | undefined
>(undefined);

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

function useGroupReadiness(
    activeGroupRef: RefObject<GroupSnapshot | null>,
    audioStateRef: RefObject<ReturnType<typeof useAudioState>>,
    controlsRef: RefObject<ReturnType<typeof useAudioControls>>,
    scheduleGroupResyncRef: RefObject<(groupId?: string) => void>,
) {
    const [trackAvailability, setTrackAvailability] = useState<
        Map<number, AvailabilityItem>
    >(new Map());
    const readyReportRunnerRef = useRef<ListenTogetherReadyReportRunner | null>(
        null,
    );
    const availabilitySwapLoadListenerRef = useRef<(() => void) | null>(null);
    const trackAvailabilityRef = useRef<Map<number, AvailabilityItem>>(
        new Map(),
    );
    const trackAvailabilityStateVersionRef = useRef<number | null>(null);
    const lastLoadedTrackIdRef = useRef<string | null>(null);

    const readReadyReportSnapshot = useCallback(
        (target: ReadyReportTarget, elapsedMs: number) => {
            const state = audioStateRef.current;
            const currentPlayback = activeGroupRef.current?.playback;
            const availabilityMatchesState =
                trackAvailabilityStateVersionRef.current !== null &&
                currentPlayback?.stateVersion ===
                    trackAvailabilityStateVersionRef.current &&
                currentPlayback?.currentIndex === target.currentIndex;
            const availabilityExpected = availabilityMatchesState
                ? trackAvailabilityRef.current.get(target.currentIndex)
                : undefined;
            return {
                expectedTrackId: target.trackId,
                serverQueuedTrackId:
                    currentPlayback?.queue?.[target.currentIndex]?.id ?? null,
                expectedLocalTrackId:
                    availabilityExpected?.localTrackId ?? null,
                activeTrackId: state.currentTrack?.id ?? null,
                queuedTrackId:
                    state.queue[target.currentIndex]?.id ??
                    state.queue[state.currentIndex]?.id ??
                    null,
                loadedTrackId: lastLoadedTrackIdRef.current,
                engineDurationSec: playbackEngine.getDuration(),
                engineCurrentTimeSec: playbackEngine.getCurrentTime(),
                elapsedMs,
                maxWaitMs: LT_READY_REPORT_MAX_WAIT_MS,
            };
        },
        [activeGroupRef, audioStateRef],
    );

    const getReadyReportRunner = useCallback(() => {
        readyReportRunnerRef.current ??= new ListenTogetherReadyReportRunner({
            engineOn: (listener) => playbackEngine.on("load", listener),
            engineOff: (listener) => playbackEngine.off("load", listener),
            readSnapshot: readReadyReportSnapshot,
            reportReady: () => listenTogetherSocket.reportReady(),
            recover: (reason, details) => {
                log.warn(reason, details);
                scheduleGroupResyncRef.current(activeGroupRef.current?.id);
            },
        });
        return readyReportRunnerRef.current;
    }, [activeGroupRef, readReadyReportSnapshot, scheduleGroupResyncRef]);

    const clearObsoleteReadyReportLoadListener = useCallback(
        (nextTrackIndex: number, nextTrackId: string | null) => {
            getReadyReportRunner().detachLoadListenerIfObsolete(
                nextTrackIndex,
                nextTrackId,
            );
        },
        [getReadyReportRunner],
    );

    const clearAvailabilitySwapLoadListener = useCallback(() => {
        const listener = availabilitySwapLoadListenerRef.current;
        if (!listener) return;
        playbackEngine.off("load", listener);
        availabilitySwapLoadListenerRef.current = null;
    }, []);

    useEffect(() => {
        trackAvailabilityRef.current = trackAvailability;
    }, [trackAvailability]);
    useEffect(() => {
        const onLoad = () => {
            lastLoadedTrackIdRef.current =
                audioStateRef.current.currentTrack?.id ?? null;
        };

        playbackEngine.on("load", onLoad);
        return () => {
            playbackEngine.off("load", onLoad);
            readyReportRunnerRef.current?.cancel();
            clearAvailabilitySwapLoadListener();
        };
    }, [audioStateRef, clearAvailabilitySwapLoadListener]);

    const resetReadiness = useCallback(() => {
        readyReportRunnerRef.current?.cancel();
        clearAvailabilitySwapLoadListener();
        lastLoadedTrackIdRef.current = null;
        trackAvailabilityStateVersionRef.current = null;
        trackAvailabilityRef.current = new Map();
        setTrackAvailability(trackAvailabilityRef.current);
    }, [clearAvailabilitySwapLoadListener]);

    const availabilityForVersion = useCallback(
        (version: number) =>
            trackAvailabilityStateVersionRef.current === version
                ? trackAvailabilityRef.current
                : null,
        [],
    );
    const onAvailability = useCallback(
        (data: GroupAvailabilityEvent) => {
            const availabilityMap = new Map<number, AvailabilityItem>();
            for (const item of data.availability ?? []) {
                availabilityMap.set(item.queueIndex, item);
            }
            setTrackAvailability(availabilityMap);
            trackAvailabilityStateVersionRef.current = data.stateVersion;

            const group = activeGroupRef.current;
            if (!group?.playback?.queue) return;

            const mappedQueue = group.playback.queue.map((item, index) =>
                toLocalTrack(item, availabilityMap.get(index)),
            );
            const safeIndex =
                mappedQueue.length > 0
                    ? Math.min(
                          Math.max(group.playback.currentIndex, 0),
                          mappedQueue.length - 1,
                      )
                    : 0;
            const state = audioStateRef.current;
            const targetTrack = mappedQueue[safeIndex] ?? null;
            const loadedTrackId = state.currentTrack?.id ?? null;
            startTransition(() => {
                state.setQueue(mappedQueue);
            });
            if ((targetTrack?.id ?? null) === loadedTrackId) return;

            const currentTimeSec = playbackEngine.getCurrentTime();
            const resumePositionSec = Number.isFinite(currentTimeSec)
                ? Math.max(0, currentTimeSec)
                : 0;
            clearAvailabilitySwapLoadListener();
            const onSwappedTrackLoaded = () => {
                if (
                    audioStateRef.current.currentTrack?.id !== targetTrack?.id
                ) {
                    return;
                }
                clearAvailabilitySwapLoadListener();
                controlsRef.current.seek(resumePositionSec, {
                    allowListenTogetherFollower: true,
                    suppressListenTogetherBroadcast: true,
                });
            };
            availabilitySwapLoadListenerRef.current = onSwappedTrackLoaded;
            playbackEngine.on("load", onSwappedTrackLoaded);

            startTransition(() => {
                state.setCurrentIndex(safeIndex);
                state.setCurrentTrack(targetTrack);
            });
        },
        [
            activeGroupRef,
            audioStateRef,
            controlsRef,
            clearAvailabilitySwapLoadListener,
        ],
    );

    const onWaiting = useCallback(
        (data: WaitingEvent) => {
            const runner = getReadyReportRunner();
            const trackAvailabilityForIndex = trackAvailabilityRef.current.get(
                data.currentIndex,
            );
            if (trackAvailabilityForIndex?.available === false) {
                runner.cancel();
                void listenTogetherSocket.reportReady().catch((error) => {
                    log.warn("Readiness report failed for unavailable track", {
                        queueIndex: data.currentIndex,
                        reason: trackAvailabilityForIndex.reason,
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    });
                });
                return;
            }

            // The server says "buffer this track and report ready".
            // The runner reports on the matching engine load event,
            // with bounded polling as a fallback.
            runner.begin({
                currentIndex: data.currentIndex,
                trackId: data.trackId ?? null,
            });
        },
        [getReadyReportRunner],
    );

    return {
        trackAvailability,
        availabilityForVersion,
        onAvailability,
        onWaiting,
        resetReadiness,
        clearObsoleteReadyReportLoadListener,
    };
}

/**
 * Renders the ListenTogetherProvider component.
 */
export function ListenTogetherProvider({ children }: { children: ReactNode }) {
    const { isAuthenticated, user } = useAuth();
    const audioState = useAudioState();
    const controls = useAudioControls();

    // State
    const [activeGroup, setActiveGroup] = useState<GroupSnapshot | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const {
        connectionState,
        setError,
        resetRoute,
        validateSocketRoute,
        resetConnection,
        hasEverConnectedRef,
        awaitingInitialStateRef,
        pendingReconnectAudioRecoveryRef,
        connectionEvents,
        mountedRef,
    } = useListenTogetherConnection();

    // Refs to avoid stale closures in socket callbacks
    const activeGroupRef = useRef<GroupSnapshot | null>(null);
    const lastAppliedVersionRef = useRef(0);
    const membershipOrderingRef = useRef(
        new ListenTogetherMembershipOrdering(),
    );
    const resyncOwnershipRef = useRef(new ListenTogetherResyncOwnership());
    const isApplyingRemoteRef = useRef(false);
    const pendingHostTrackIndexRef = useRef<number | null>(null);
    const hostMustAdoptGroupPositionRef = useRef(false);
    const scheduleGroupResyncRef = useRef<(groupId?: string) => void>(() => {});
    const cancelReloadRef = useRef<(() => void) | null>(null);
    // Socket callbacks use the latest committed controls and state.
    const controlsRef = useLatestRef(controls);
    const audioStateRef = useLatestRef(audioState);
    const {
        trackAvailability,
        availabilityForVersion,
        onAvailability,
        onWaiting,
        resetReadiness,
        clearObsoleteReadyReportLoadListener,
    } = useGroupReadiness(
        activeGroupRef,
        audioStateRef,
        controlsRef,
        scheduleGroupResyncRef,
    );
    const forgetActiveGroup = useCallback(() => {
        resyncOwnershipRef.current.advance();
        activeGroupRef.current = null;
        setActiveGroup(null);
        lastAppliedVersionRef.current = 0;
        membershipOrderingRef.current.clear();
    }, []);

    const retireGroupPlayback = useCallback(() => {
        cancelReloadRef.current?.();
        resetReadiness();
        pendingReconnectAudioRecoveryRef.current = false;
        pendingHostTrackIndexRef.current = null;
        hostMustAdoptGroupPositionRef.current = false;
        isApplyingRemoteRef.current = false;
    }, [resetReadiness, pendingReconnectAudioRecoveryRef]);
    const adoptActiveMembership = useCallback(
        (group: GroupSnapshot) => {
            if (
                activeGroupRef.current &&
                activeGroupRef.current.id !== group.id
            ) {
                retireGroupPlayback();
            }
            resyncOwnershipRef.current.advance();
            lastAppliedVersionRef.current = group.playback?.stateVersion ?? 0;
            membershipOrderingRef.current.adopt(
                group.id,
                group.membershipVersion,
            );
            activeGroupRef.current = group;
            setActiveGroup(group);
        },
        [retireGroupPlayback],
    );

    const clearActiveMembership = useCallback(() => {
        retireGroupPlayback();
        resetConnection();
        forgetActiveGroup();
        setListenTogetherSessionSnapshot(null);
        setListenTogetherMembershipPending(false);
        listenTogetherSocket.disconnect();
    }, [forgetActiveGroup, retireGroupPlayback, resetConnection]);

    const handleMembershipRevoked = useCallback(
        (revokedGroupId: string) => {
            if (activeGroupRef.current?.id !== revokedGroupId) return;
            clearActiveMembership();
            toast.info("You left the Listen Together group");
        },
        [clearActiveMembership],
    );

    const scheduleGroupResync = useCallback(
        (requestedGroupId?: string | null) => {
            scheduleGenerationScopedListenTogetherResync({
                groupId: requestedGroupId ?? activeGroupRef.current?.id ?? null,
                ownership: resyncOwnershipRef.current,
                request: requestListenTogetherGroupResync,
                isTerminalError: isTerminalListenTogetherMembershipError,
                onTerminalError: handleMembershipRevoked,
                onTransientError: (resyncError) => {
                    log.warn("Group resync failed", { error: resyncError });
                },
            });
        },
        [handleMembershipRevoked],
    );

    // Keep refs in sync
    useEffect(() => {
        activeGroupRef.current = activeGroup;
    }, [activeGroup]);
    useEffect(() => {
        const ownership = resyncOwnershipRef.current;
        return () => {
            ownership.advance();
            listenTogetherSocket.disconnect();
            setListenTogetherSessionSnapshot(null);
            setListenTogetherMembershipPending(false);
            cancelReloadRef.current?.();
        };
    }, []);
    useEffect(() => {
        scheduleGroupResyncRef.current = scheduleGroupResync;
    }, [scheduleGroupResync]);

    const canCurrentUserControlHostPlayback = useCallback(
        (group: GroupSnapshot | null): boolean => {
            if (!group) return false;
            return canIssueListenTogetherHostPlaybackCommand({
                activeGroupId: group.id,
                hostUserId: group.hostUserId,
                userId: user?.id,
                snapshot: getListenTogetherSessionSnapshot(),
            });
        },
        [user?.id],
    );
    const isHost = canCurrentUserControlHostPlayback(activeGroup);
    // -----------------------------------------------------------------------
    // Player manipulation helpers (defined before the callbacks that use them)
    // -----------------------------------------------------------------------

    const applyPlaybackToPlayer = useCallback(
        (snapshot: GroupSnapshot) => {
            const pb = snapshot.playback;
            if (!pb || !Array.isArray(pb.queue)) return;
            const availabilityForState = availabilityForVersion(
                pb.stateVersion,
            );
            const mappedQueue = pb.queue.map((item, index) =>
                toLocalTrack(item, availabilityForState?.get(index)),
            );
            const safeIndex =
                mappedQueue.length > 0
                    ? Math.min(
                          Math.max(pb.currentIndex, 0),
                          mappedQueue.length - 1,
                      )
                    : 0;
            const targetTrack = mappedQueue[safeIndex] ?? null;

            const state = audioStateRef.current;
            const ctrl = controlsRef.current;
            const isCurrentClientHost =
                canCurrentUserControlHostPlayback(snapshot);
            const outgoingTrackId = state.currentTrack?.id ?? null;
            const trackChanged = outgoingTrackId !== (targetTrack?.id ?? null);
            markTrackChange(outgoingTrackId, targetTrack?.id ?? null);

            if (
                pendingHostTrackIndexRef.current !== null &&
                pendingHostTrackIndexRef.current !== safeIndex
            ) {
                pendingHostTrackIndexRef.current = null;
            }
            clearObsoleteReadyReportLoadListener(
                safeIndex,
                pb.queue[safeIndex]?.id ?? null,
            );
            isApplyingRemoteRef.current = true;

            // Pause before switching tracks to prevent buffered audio from
            // the old track replaying during the async transition.
            if (trackChanged && playbackEngine.isPlaying()) {
                ctrl.pause({ suppressListenTogetherBroadcast: true });
            }

            // Set queue + track
            state.setPlaybackType("track");
            state.setQueue(mappedQueue);
            state.setCurrentIndex(safeIndex);
            state.setCurrentTrack(targetTrack);
            state.setCurrentAudiobook(null);
            state.setCurrentPodcast(null);
            state.setIsShuffle(false); // Sync groups don't use shuffle
            state.setVibeMode(false);

            if (!isCurrentClientHost || hostMustAdoptGroupPositionRef.current) {
                const { targetSec, drifted } = resolveFollowerSeekTarget({
                    positionMs: pb.positionMs,
                    serverTimeMs: pb.serverTime,
                    isPlaying: pb.isPlaying,
                    trackDurationSec: targetTrack?.duration,
                    currentTimeSec: playbackEngine.getCurrentTime(),
                    nowMs: Date.now(),
                    clockOffsetMs: getServerClockOffsetMs(),
                });
                // Adopting hosts seek even inside the drift threshold.
                if (
                    (isCurrentClientHost &&
                        hostMustAdoptGroupPositionRef.current) ||
                    drifted ||
                    trackChanged
                ) {
                    ctrl.seek(targetSec, {
                        allowListenTogetherFollower: true,
                        suppressListenTogetherBroadcast: true,
                    });
                }
                hostMustAdoptGroupPositionRef.current = false;
            }

            // Play/pause — skip resume when a reconnect audio recovery is pending,
            // because recoverAudioAfterReconnect will reload the stream and resume
            // after the reload completes. Resuming here would race with the reload
            // and cause overlapping audio. Pause must still be applied so that a
            // paused host state is respected (recoverAudioAfterReconnect exits
            // early when !pb.isPlaying).
            if (pendingReconnectAudioRecoveryRef.current && pb.isPlaying) {
                // Let recoverAudioAfterReconnect handle resume after reload
            } else if (pb.isPlaying) {
                resumeGroupForRole(isCurrentClientHost, ctrl.resume, pb);
            } else {
                ctrl.pause({ suppressListenTogetherBroadcast: true });
            }

            queueMicrotask(() => {
                isApplyingRemoteRef.current = false;
            });
        },
        [
            availabilityForVersion,
            audioStateRef,
            canCurrentUserControlHostPlayback,
            clearObsoleteReadyReportLoadListener,
            controlsRef,
            pendingReconnectAudioRecoveryRef,
        ],
    );

    const applyDeltaToPlayer = useCallback(
        (delta: PlaybackDelta) => {
            // Ignore deltas while a reconnect audio recovery is in progress.
            // recoverAudioAfterReconnect owns the reload+resume lifecycle;
            // applying a delta here would race with that reload.
            if (pendingReconnectAudioRecoveryRef.current) return;

            const state = audioStateRef.current;
            const ctrl = controlsRef.current;
            const isCurrentClientHost = canCurrentUserControlHostPlayback(
                activeGroupRef.current,
            );

            isApplyingRemoteRef.current = true;

            // Handle track change if currentIndex changed
            const currentQueue = state.queue;
            let trackChanged = false;
            if (currentQueue.length > 0) {
                const safeIdx = Math.min(
                    Math.max(delta.currentIndex, 0),
                    currentQueue.length - 1,
                );
                const queueItem = currentQueue[safeIdx] ?? null;
                // Listen Together queues are music-only; ignore episode entries.
                const effectiveTrack =
                    queueItem && !isEpisodeQueueItem(queueItem)
                        ? queueItem
                        : null;
                trackChanged = effectiveTrack?.id !== state.currentTrack?.id;
                if (
                    pendingHostTrackIndexRef.current !== null &&
                    pendingHostTrackIndexRef.current !== safeIdx
                ) {
                    pendingHostTrackIndexRef.current = null;
                }
                clearObsoleteReadyReportLoadListener(safeIdx, delta.trackId);
                if (trackChanged) {
                    markTrackChange(
                        state.currentTrack?.id ?? null,
                        effectiveTrack?.id ?? null,
                    );
                    // Pause before switching to prevent buffered audio from the old
                    // track replaying during the async transition.
                    if (playbackEngine.isPlaying()) {
                        ctrl.pause({ suppressListenTogetherBroadcast: true });
                    }
                    state.selectQueueIndex(safeIdx);
                    state.setCurrentTrack(effectiveTrack);
                } else if (safeIdx !== state.currentIndex) {
                    state.selectQueueIndex(safeIdx);
                }
            }

            if (!isCurrentClientHost) {
                const safeTrackIdx =
                    currentQueue.length > 0
                        ? Math.min(
                              Math.max(delta.currentIndex, 0),
                              currentQueue.length - 1,
                          )
                        : -1;
                const track =
                    safeTrackIdx >= 0 ? currentQueue[safeTrackIdx] : undefined;
                const { targetSec, drifted } = resolveFollowerSeekTarget({
                    positionMs: delta.positionMs,
                    serverTimeMs: delta.serverTime,
                    isPlaying: delta.isPlaying,
                    trackDurationSec: track?.duration,
                    currentTimeSec: playbackEngine.getCurrentTime(),
                    nowMs: Date.now(),
                    clockOffsetMs: getServerClockOffsetMs(),
                });
                if (drifted) {
                    ctrl.seek(targetSec, {
                        allowListenTogetherFollower: true,
                        suppressListenTogetherBroadcast: true,
                    });
                }
            }

            // Play/pause — after a track change, always call resume if delta says
            // playing, because the pre-switch pause may have cleared isPlaying state.
            if (
                delta.isPlaying &&
                (trackChanged || !playbackEngine.isPlaying())
            ) {
                resumeGroupForRole(isCurrentClientHost, ctrl.resume, delta);
            } else if (!delta.isPlaying && playbackEngine.isPlaying()) {
                ctrl.pause({ suppressListenTogetherBroadcast: true });
            }

            queueMicrotask(() => {
                isApplyingRemoteRef.current = false;
            });
        },
        [
            audioStateRef,
            canCurrentUserControlHostPlayback,
            clearObsoleteReadyReportLoadListener,
            controlsRef,
            pendingReconnectAudioRecoveryRef,
        ],
    );

    const recoverAudioAfterReconnect = useCallback(
        (snapshot: GroupSnapshot) => {
            cancelReloadRef.current?.();
            const pb = snapshot.playback;
            if (
                !pb?.isPlaying ||
                !Array.isArray(pb.queue) ||
                pb.queue.length === 0
            ) {
                pendingReconnectAudioRecoveryRef.current = false;
                return;
            }

            const safeIndex = Math.min(
                Math.max(pb.currentIndex, 0),
                pb.queue.length - 1,
            );
            const targetTrack = pb.queue[safeIndex];
            if (!targetTrack) {
                pendingReconnectAudioRecoveryRef.current = false;
                return;
            }
            if (isPlaybackAutoRestartSuppressed()) {
                pendingReconnectAudioRecoveryRef.current = false;
                return;
            }

            const isCurrentClientHost =
                canCurrentUserControlHostPlayback(snapshot);
            const targetSec = resolveReconnectSeekTarget({
                isHost: isCurrentClientHost,
                positionMs: pb.positionMs,
                serverTimeMs: pb.serverTime,
                isPlaying: pb.isPlaying,
                trackDurationSec: targetTrack.duration,
                currentTimeSec: playbackEngine.getCurrentTime(),
                nowMs: Date.now(),
                clockOffsetMs: getServerClockOffsetMs(),
            });

            const detach = () => {
                clearTimeout(timeout);
                playbackEngine.off("load", onReloaded);
                cancelReloadRef.current = null;
            };
            const onReloaded = () => {
                detach();
                pendingReconnectAudioRecoveryRef.current = false;
                const active = activeGroupRef.current;
                if (!active?.playback?.isPlaying) return;

                controlsRef.current.seek(targetSec, {
                    allowListenTogetherFollower: true,
                    suppressListenTogetherBroadcast: true,
                });
                resumeGroupForRole(
                    isCurrentClientHost,
                    controlsRef.current.resume,
                    active.playback,
                );
            };

            const timeout = setTimeout(() => {
                detach();
                pendingReconnectAudioRecoveryRef.current = false;
            }, 10_000);
            cancelReloadRef.current = detach;
            playbackEngine.on("load", onReloaded);
            playbackEngine.reload();
        },
        [
            canCurrentUserControlHostPlayback,
            controlsRef,
            pendingReconnectAudioRecoveryRef,
        ],
    );

    // -----------------------------------------------------------------------
    // Apply remote state to local player
    // -----------------------------------------------------------------------

    /**
     * Core sync function: takes a group snapshot and drives the local player
     * to match. Only runs for followers (non-controllers) or on initial join.
     */
    const applyGroupState = useCallback(
        (snapshot: GroupSnapshot, forceApply: boolean = false) => {
            const incomingVersion = snapshot.playback?.stateVersion ?? 0;
            const shouldApplyPlayback = forceApply
                ? incomingVersion >= lastAppliedVersionRef.current
                : incomingVersion > lastAppliedVersionRef.current;
            const shouldApplyMembership = membershipOrderingRef.current.accepts(
                snapshot.id,
                snapshot.membershipVersion,
            );
            setActiveGroup((prev) => {
                let next: GroupSnapshot;
                if (!prev || shouldApplyPlayback) {
                    next = snapshot;
                } else {
                    // Preserve the latest known playback fields to prevent
                    // stale/equal-version snapshots from visually rewinding track state.
                    next = {
                        ...snapshot,
                        syncState: prev.syncState,
                        playback: prev.playback,
                    };
                }
                next = membershipOrderingRef.current.preserveNewerMembership(
                    next,
                    prev,
                    shouldApplyMembership,
                );
                // Sync ref immediately so socket handlers that read activeGroupRef
                // (e.g. onAvailability) see the latest state without waiting for
                // the useEffect render cycle.
                activeGroupRef.current = next;
                return next;
            });

            if (!shouldApplyPlayback) return;
            lastAppliedVersionRef.current = incomingVersion;

            applyPlaybackToPlayer(snapshot);
        },
        [applyPlaybackToPlayer],
    );

    /**
     * Apply a lightweight playback delta (play/pause/seek).
     * Lighter than full state — doesn't touch the queue.
     */
    const applyPlaybackDelta = useCallback(
        (delta: PlaybackDelta) => {
            if (!activeGroupRef.current) return;

            // Ignore stale/equal versions so late packets cannot cause track/index flicker.
            if (delta.stateVersion <= lastAppliedVersionRef.current) return;
            lastAppliedVersionRef.current = delta.stateVersion;

            // Update local group state
            setActiveGroup((prev) => {
                if (!prev) return prev;
                const next = {
                    ...prev,
                    playback: {
                        ...prev.playback,
                        isPlaying: delta.isPlaying,
                        positionMs: delta.positionMs,
                        serverTime: delta.serverTime,
                        stateVersion: delta.stateVersion,
                        currentIndex: delta.currentIndex,
                        trackId: delta.trackId,
                    },
                    syncState: (delta.isPlaying ? "playing" : "paused") as
                        "playing" | "paused",
                };
                activeGroupRef.current = next;
                return next;
            });

            applyDeltaToPlayer(delta);
        },
        [applyDeltaToPlayer],
    );

    /**
     * Apply a queue delta — queue changed server-side.
     */
    const applyQueueDelta = useCallback(
        (delta: QueueDelta) => {
            // Ignore stale/equal versions so late queue packets cannot rewind visuals.
            if (delta.stateVersion <= lastAppliedVersionRef.current) return;
            lastAppliedVersionRef.current = delta.stateVersion;

            setActiveGroup((prev) => {
                if (!prev) return prev;
                const next = {
                    ...prev,
                    playback: {
                        ...prev.playback,
                        queue: delta.queue,
                        currentIndex: delta.currentIndex,
                        trackId: delta.trackId,
                        stateVersion: delta.stateVersion,
                    },
                };
                activeGroupRef.current = next;
                return next;
            });

            // Rebuild local queue from sync queue
            if (!Array.isArray(delta.queue)) return;
            const availabilityForState = availabilityForVersion(
                delta.stateVersion,
            );
            const mappedQueue = delta.queue.map((item, index) =>
                toLocalTrack(item, availabilityForState?.get(index)),
            );
            const safeIndex =
                mappedQueue.length > 0
                    ? Math.min(
                          Math.max(delta.currentIndex, 0),
                          mappedQueue.length - 1,
                      )
                    : 0;

            if (
                pendingHostTrackIndexRef.current !== null &&
                pendingHostTrackIndexRef.current !== safeIndex
            ) {
                pendingHostTrackIndexRef.current = null;
            }
            clearObsoleteReadyReportLoadListener(safeIndex, delta.trackId);
            isApplyingRemoteRef.current = true;
            const aState = audioStateRef.current;
            markTrackChange(
                aState.currentTrack?.id ?? null,
                mappedQueue[safeIndex]?.id ?? null,
            );

            startTransition(() => {
                aState.setPlaybackType("track");
                aState.setQueue(mappedQueue);
                aState.setCurrentIndex(safeIndex);
                aState.setCurrentTrack(mappedQueue[safeIndex] ?? null);
                aState.setCurrentAudiobook(null);
                aState.setCurrentPodcast(null);
                aState.setVibeMode(false);
            });

            // Allow time for the deferred startTransition to commit before clearing
            setTimeout(() => {
                isApplyingRemoteRef.current = false;
            }, 100);
        },
        [
            audioStateRef,
            availabilityForVersion,
            clearObsoleteReadyReportLoadListener,
        ],
    );

    // -----------------------------------------------------------------------
    // Socket.IO lifecycle
    // -----------------------------------------------------------------------

    /** Connect to Socket.IO and wire up event handlers. */
    const connectSocket = useCallback(
        (groupId: string, options?: { adoptGroupPosition?: boolean }) => {
            membershipOrderingRef.current.accepts(
                groupId,
                activeGroupRef.current?.id === groupId
                    ? activeGroupRef.current.membershipVersion
                    : undefined,
            );
            awaitingInitialStateRef.current = true;
            // One-shot adoption: only a session's first-ever connection
            // hydrates; reading the ref here avoids stale-closure decisions.
            hostMustAdoptGroupPositionRef.current =
                options?.adoptGroupPosition ?? !hasEverConnectedRef.current;

            const shouldApplyMembershipEvent = (
                membershipVersion?: number,
            ): boolean => {
                const decision = membershipOrderingRef.current.decideEvent(
                    groupId,
                    membershipVersion,
                );
                if (decision === "resync") {
                    scheduleGroupResync(groupId);
                }
                return decision === "apply";
            };

            listenTogetherSocket.connect({
                onGroupState: (snapshot) => {
                    const forceApply = awaitingInitialStateRef.current;
                    const shouldRecoverAudio =
                        pendingReconnectAudioRecoveryRef.current;
                    awaitingInitialStateRef.current = false;
                    applyGroupState(snapshot, forceApply);
                    if (shouldRecoverAudio) {
                        // Note: the ref stays true until recoverAudioAfterReconnect
                        // completes (or exits early), so deltas are suppressed during
                        // the async reload window.
                        recoverAudioAfterReconnect(snapshot);
                    }
                },
                onPlaybackDelta: (delta) => applyPlaybackDelta(delta),
                onQueueDelta: (delta) => applyQueueDelta(delta),
                onAvailability,
                onWaiting,
                onPlayAt: (data: PlayAtEvent) => {
                    // Synchronized start: the server says "play at positionMs at serverTime"
                    const state = audioStateRef.current;
                    const ctrl = controlsRef.current;

                    if (data.stateVersion <= lastAppliedVersionRef.current)
                        return;
                    lastAppliedVersionRef.current = data.stateVersion;

                    isApplyingRemoteRef.current = true;

                    setActiveGroup((prev) => {
                        if (!prev) return prev;
                        const next = {
                            ...prev,
                            syncState: "playing" as const,
                            playback: {
                                ...prev.playback,
                                isPlaying: true,
                                positionMs: data.positionMs,
                                serverTime: data.serverTime,
                                stateVersion: data.stateVersion,
                            },
                        };
                        activeGroupRef.current = next;
                        return next;
                    });

                    const group = activeGroupRef.current;
                    const isCurrentClientHost =
                        canCurrentUserControlHostPlayback(group);
                    pendingHostTrackIndexRef.current = null;

                    if (isCurrentClientHost) {
                        if (!playbackEngine.isPlaying()) {
                            ctrl.resume({
                                suppressListenTogetherBroadcast: true,
                            });
                        }
                        queueMicrotask(() => {
                            isApplyingRemoteRef.current = false;
                        });
                        return;
                    }

                    const targetMs = computeCompensatedTargetMs(
                        data.positionMs,
                        data.serverTime,
                        Date.now(),
                        getServerClockOffsetMs(),
                        5_000,
                    );
                    const targetSec = targetMs / 1000;
                    const track = state.queue[state.currentIndex];
                    const clampedSec = track?.duration
                        ? Math.min(targetSec, track.duration)
                        : targetSec;

                    ctrl.seek(Math.max(0, clampedSec), {
                        allowListenTogetherFollower: true,
                        suppressListenTogetherBroadcast: true,
                    });
                    resumeListenTogetherPlayback(ctrl.resume, data);

                    queueMicrotask(() => {
                        isApplyingRemoteRef.current = false;
                    });
                },
                onMemberJoined: (data) => {
                    if (isStaleGroupEvent(data, groupId)) return;
                    if (!shouldApplyMembershipEvent(data.membershipVersion))
                        return;
                    if (data.userId !== user?.id)
                        toast.info(`${data.username} joined`);
                    setActiveGroup((prev) => {
                        if (!prev) return prev;
                        const exists = prev.members.some(
                            (m) => m.userId === data.userId,
                        );
                        if (exists) return prev;
                        const next = {
                            ...prev,
                            membershipVersion:
                                data.membershipVersion ??
                                prev.membershipVersion,
                            members: [
                                ...prev.members,
                                {
                                    userId: data.userId,
                                    username: data.username,
                                    isHost: false,
                                    joinedAt: new Date().toISOString(),
                                    isConnected: true,
                                },
                            ],
                        };
                        activeGroupRef.current = next;
                        return next;
                    });
                },
                onMemberPresence: (data) => {
                    if (isStaleGroupEvent(data, groupId)) return;
                    if (!shouldApplyMembershipEvent(data.membershipVersion))
                        return;
                    setActiveGroup((prev) => {
                        const updated = applyGroupMemberPresence(prev, data);
                        if (!updated) return updated;
                        const next = {
                            ...updated,
                            membershipVersion:
                                data.membershipVersion ??
                                updated.membershipVersion,
                        };
                        activeGroupRef.current = next;
                        return next;
                    });
                },
                onMemberLeft: (data) => {
                    if (isStaleGroupEvent(data, groupId)) return;
                    if (!shouldApplyMembershipEvent(data.membershipVersion))
                        return;
                    if (data.userId === user?.id) {
                        handleMembershipRevoked(data.groupId ?? groupId);
                        return;
                    }
                    toast.info(`${data.username} left`);
                    setActiveGroup((prev) => {
                        if (!prev) return prev;
                        const updated = {
                            ...prev,
                            membershipVersion:
                                data.membershipVersion ??
                                prev.membershipVersion,
                            members: prev.members.filter(
                                (m) => m.userId !== data.userId,
                            ),
                            hostUserId: data.newHostUserId ?? prev.hostUserId,
                        };
                        if (data.newHostUserId) {
                            updated.members = updated.members.map((m) => ({
                                ...m,
                                isHost: m.userId === data.newHostUserId,
                            }));
                            if (data.newHostUserId === user?.id) {
                                toast.success("You are now the host!");
                            }
                        }
                        activeGroupRef.current = updated;
                        return updated;
                    });
                },
                onMembershipRevoked: (data) => {
                    if (!shouldApplyMembershipEvent(data.membershipVersion))
                        return false;
                    handleMembershipRevoked(data.groupId);
                    return true;
                },
                onGroupEnded: (_data) => {
                    clearActiveMembership();
                    toast.info("Listen Together session ended");
                },
                ...connectionEvents,
                onRejoinFailed: () => {
                    scheduleGroupResync(activeGroupRef.current?.id);
                },
            });

            // The socket retains the active group for reconnects.
            listenTogetherSocket.joinGroup(groupId).catch(() => {
                // Expected to fail before socket connects; onConnect handler retries
            });
        },
        [
            connectionEvents,
            hasEverConnectedRef,
            awaitingInitialStateRef,
            pendingReconnectAudioRecoveryRef,
            applyGroupState,
            applyPlaybackDelta,
            applyQueueDelta,
            audioStateRef,
            onWaiting,
            onAvailability,
            canCurrentUserControlHostPlayback,
            clearActiveMembership,
            controlsRef,
            handleMembershipRevoked,
            recoverAudioAfterReconnect,
            scheduleGroupResync,
            user?.id,
        ],
    );

    // -----------------------------------------------------------------------
    // Initial group fetch on mount
    // -----------------------------------------------------------------------

    useEffect(() => {
        if (!isAuthenticated) {
            setListenTogetherMembershipPending(false);
            queueMicrotask(() => {
                if (!mountedRef.current) return;
                clearActiveMembership();
                setIsLoading(false);
                resetRoute();
            });
            return;
        }

        let mounted = true;

        // Fetch the user's active group (if any) and connect if found.
        // We start the async operation immediately; the loading state is
        // set before the first render via the useState(true) initializer.
        (async () => {
            try {
                const routeOk = await validateSocketRoute();
                if (!mounted) return;
                const groupSnapshot = await api.getMyListenGroup();
                if (!mounted) return;

                if (
                    !groupSnapshot?.id ||
                    !groupSnapshot.playback ||
                    !Array.isArray(groupSnapshot.members)
                ) {
                    if (groupSnapshot?.id)
                        log.warn("Ignoring malformed group snapshot");
                    forgetActiveGroup();
                    return;
                }
                adoptActiveMembership(groupSnapshot);
                if (routeOk) {
                    connectSocket(groupSnapshot.id);
                }
            } catch (err) {
                if (!mounted) return;
                log.error("Failed to fetch active group", err);
            } finally {
                if (mounted) setIsLoading(false);
            }
        })();

        return () => {
            mounted = false;
        };
    }, [
        adoptActiveMembership,
        forgetActiveGroup,
        clearActiveMembership,
        mountedRef,
        isAuthenticated,
        connectSocket,
        resetRoute,
        validateSocketRoute,
    ]);

    // Disconnect socket when group goes away
    useEffect(() => {
        if (!activeGroup && listenTogetherSocket.isConnected) {
            listenTogetherSocket.disconnect();
        }
    }, [activeGroup]);

    useEffect(() => {
        if (!activeGroup) {
            resetReadiness();
            setListenTogetherSessionSnapshot(null);
            return;
        }
        setListenTogetherSessionSnapshot({
            groupId: activeGroup.id,
            isHost: Boolean(isHost),
            playback: {
                isPlaying: Boolean(activeGroup.playback?.isPlaying),
                positionMs: Number(activeGroup.playback?.positionMs ?? 0),
                serverTime: Number(
                    activeGroup.playback?.serverTime ??
                        Date.now() - getServerClockOffsetMs(),
                ),
                currentIndex: Number(activeGroup.playback?.currentIndex ?? 0),
            },
        });
    }, [activeGroup, isHost, resetReadiness]);

    // -----------------------------------------------------------------------
    // Push the authoritative host position while connected and not waiting.
    // Remote position is adopted only during initial session hydration.
    // -----------------------------------------------------------------------

    useEffect(() => {
        if (!activeGroup?.id || !isHost || !connectionState.isConnected) return;
        if (activeGroup?.syncState === "waiting") return;

        const interval = setInterval(() => {
            if (isApplyingRemoteRef.current) return;
            if (!listenTogetherSocket.isConnected) return;

            // Only push if we're actually playing
            if (!playbackEngine.isPlaying()) return;

            // Use seek to sync position (lightweight, no ready gate)
            const positionMs = playbackEngine.getCurrentTime() * 1000;
            listenTogetherSocket
                .seek(positionMs, lastAppliedVersionRef.current)
                .catch(() => {});
        }, 5000); // Every 5 seconds

        return () => clearInterval(interval);
    }, [
        activeGroup?.id,
        isHost,
        connectionState.isConnected,
        activeGroup?.syncState,
    ]);

    const applyOptimisticHostTrackSelection = useCallback(
        (index: number): boolean => {
            const state = audioStateRef.current;
            const queue = state.queue;
            if (!Array.isArray(queue) || queue.length === 0) return false;

            const safeIndex = Math.min(Math.max(index, 0), queue.length - 1);
            const targetTrack = queue[safeIndex] ?? null;
            // Listen Together queues are music-only; ignore episode entries.
            if (!targetTrack || isEpisodeQueueItem(targetTrack)) return false;
            pendingHostTrackIndexRef.current = safeIndex;
            clearObsoleteReadyReportLoadListener(safeIndex, targetTrack.id);
            const optimisticSelectionPolicy =
                getListenTogetherOptimisticTrackSelectionPolicy();
            if (optimisticSelectionPolicy.guardRemoteApply) {
                isApplyingRemoteRef.current = true;
            }

            // Pause current playback immediately to avoid stale audio while
            // the host navigation emit is still in-flight, then re-assert
            // playing so the load effect auto-plays the new track.
            controlsRef.current.pause({
                suppressListenTogetherBroadcast: true,
            });
            state.setPlaybackType("track");
            state.selectQueueIndex(safeIndex);
            state.setCurrentTrack(targetTrack);
            state.setCurrentAudiobook(null);
            state.setCurrentPodcast(null);
            state.setVibeMode(false);
            controlsRef.current.seek(0, {
                allowListenTogetherFollower: true,
                suppressListenTogetherBroadcast: true,
            });
            controlsRef.current.resume({
                suppressListenTogetherBroadcast: true,
            });
            if (optimisticSelectionPolicy.guardRemoteApply) {
                queueMicrotask(() => {
                    isApplyingRemoteRef.current = false;
                });
            }
            return true;
        },
        [audioStateRef, clearObsoleteReadyReportLoadListener, controlsRef],
    );

    const resolveAdjacentHostTrackIndex = useCallback(
        (action: "next" | "previous"): number | null => {
            const state = audioStateRef.current;
            return resolveListenTogetherNavigationIndex({
                action,
                queueLength: state.queue.length,
                currentIndex: state.currentIndex,
                currentPositionMs: Math.max(
                    0,
                    playbackEngine.getCurrentTime() * 1000,
                ),
            });
        },
        [audioStateRef],
    );

    // -----------------------------------------------------------------------
    // Actions — cold path (REST)
    // -----------------------------------------------------------------------

    const startMembership = useCallback(
        async (
            action: "create" | "join",
            request: () => Promise<GroupSnapshot>,
        ) => {
            if (!mountedRef.current) return null;
            setListenTogetherMembershipPending(
                resolveListenTogetherMembershipPendingState(action),
            );
            try {
                setError(null);
                const routeOk = await validateSocketRoute();
                if (!mountedRef.current) return null;
                if (!routeOk) {
                    setError(
                        "Listen Together needs socket route forwarding. See docs/REVERSE_PROXY_AND_TUNNELS.md.",
                    );
                    toast.error(
                        "Listen Together socket route is not configured",
                    );
                    return null;
                }
                const group = await request();
                if (!mountedRef.current) return null;
                adoptActiveMembership(group);
                // A group creator has no server position to adopt.
                connectSocket(
                    group.id,
                    action === "create"
                        ? { adoptGroupPosition: false }
                        : undefined,
                );
                toast.success(
                    action === "create" ? "Group created!" : "Joined group!",
                );
                return group;
            } catch (err) {
                if (!mountedRef.current) return null;
                const message =
                    err instanceof Error
                        ? err.message
                        : `Failed to ${action} group`;
                setError(message);
                toast.error(message);
                return null;
            } finally {
                if (mountedRef.current)
                    setListenTogetherMembershipPending(false);
            }
        },
        [
            adoptActiveMembership,
            connectSocket,
            mountedRef,
            setError,
            validateSocketRoute,
        ],
    );
    const createGroupAction = useCallback(
        (options?: CreateGroupOptions) =>
            startMembership("create", async () => {
                const shouldUseCurrentQueue =
                    options?.useCurrentQueue !== false;
                let queueTracks: QueueTrackInput[] = [];
                let currentTrackId: string | undefined;
                let currentTimeMs: number | undefined;
                let isPlaying: boolean | undefined;

                if (shouldUseCurrentQueue) {
                    const {
                        queueTracks: queueInputs,
                        currentTrackId: snapshotTrackId,
                    } = extractQueueTrackInputs(
                        audioState.queue,
                        audioState.currentTrack,
                    );
                    queueTracks = queueInputs;

                    const nowPlayingTrack = audioState.currentTrack;
                    const isTrackNowPlaying = Boolean(
                        audioState.playbackType === "track" &&
                        nowPlayingTrack?.id,
                    );

                    if (
                        isTrackNowPlaying &&
                        snapshotTrackId &&
                        queueTracks.length > 0
                    ) {
                        currentTrackId = snapshotTrackId;
                        currentTimeMs = Math.max(
                            0,
                            playbackEngine.getCurrentTime() * 1000,
                        );
                        isPlaying = playbackEngine.isPlaying();
                    }
                }

                const requestedQueueTrackCount = queueTracks.length;

                const group = await api.createListenGroup({
                    name: options?.name,
                    visibility: options?.visibility,
                    queueTracks,
                    currentTrackId,
                    currentTimeMs,
                    isPlaying,
                });
                if (mountedRef.current && requestedQueueTrackCount > 500) {
                    toast.info(
                        "Listen Together kept the first 500 tracks from the current queue",
                    );
                }
                return group;
            }),
        [
            audioState.queue,
            audioState.currentTrack,
            audioState.playbackType,
            mountedRef,
            startMembership,
        ],
    );
    const joinGroupAction = useCallback(
        (joinCode: string) =>
            startMembership("join", () => api.joinListenGroup(joinCode)),
        [startMembership],
    );

    const leaveGroupAction = useCallback(async () => {
        const group = activeGroupRef.current;
        if (!mountedRef.current || !group) return;

        setError(null);
        // Optimistic cleanup first so UI remains responsive even if backend is slow.
        clearActiveMembership();

        try {
            await api.leaveListenGroup(group.id);
            if (mountedRef.current) toast.success("Left Listen Together group");
        } catch (err) {
            if (!mountedRef.current) return;
            const message =
                err instanceof Error ? err.message : "Failed to leave group";
            setError(message);
            toast.error(`Leave request failed in background: ${message}`);
        }
    }, [clearActiveMembership, mountedRef, setError]);

    const clearError = useCallback(() => setError(null), [setError]);

    const recheckSocketRoute = useCallback(async (): Promise<boolean> => {
        const ok = await validateSocketRoute(true);
        if (mountedRef.current && ok) {
            const group = activeGroupRef.current;
            if (group?.id && !listenTogetherSocket.isConnected) {
                connectSocket(group.id);
            }
        }
        return ok;
    }, [connectSocket, mountedRef, validateSocketRoute]);
    // -----------------------------------------------------------------------
    // Actions — hot path (Socket.IO wrappers)
    // -----------------------------------------------------------------------
    const syncPlay = useCallback(() => {
        // Drive local player immediately for responsive feedback
        writeOrigin("manual", audioStateRef.current.currentTrack?.id ?? null);
        controlsRef.current.resume({ suppressListenTogetherBroadcast: true });
        listenTogetherSocket.play().catch(() => {});
    }, [audioStateRef, controlsRef]);
    const syncPause = useCallback(() => {
        controlsRef.current.pause({ suppressListenTogetherBroadcast: true });
        listenTogetherSocket.pause().catch(() => {});
    }, [controlsRef]);
    const syncSeek = useCallback(
        (positionMs: number) => {
            controlsRef.current.seek(positionMs / 1000, {
                allowListenTogetherFollower: true,
                suppressListenTogetherBroadcast: true,
            });
            listenTogetherSocket.seek(positionMs).catch(() => {});
        },
        [controlsRef],
    );
    const syncNext = useCallback(() => {
        const group = activeGroupRef.current;
        if (!canCurrentUserControlHostPlayback(group)) {
            return;
        }
        const nextIndex = resolveAdjacentHostTrackIndex("next");
        if (nextIndex === null) return;
        writeOrigin("manual", group?.playback.trackId ?? null);
        enqueueLatestListenTogetherHostTrackOperation({
            action: "next",
        });
        applyOptimisticHostTrackSelection(nextIndex);
    }, [
        applyOptimisticHostTrackSelection,
        canCurrentUserControlHostPlayback,
        resolveAdjacentHostTrackIndex,
    ]);
    const syncPrevious = useCallback(() => {
        const group = activeGroupRef.current;
        if (!canCurrentUserControlHostPlayback(group)) {
            return;
        }
        const prevIndex = resolveAdjacentHostTrackIndex("previous");
        if (prevIndex === null) return;
        writeOrigin("manual", group?.playback.trackId ?? null);
        enqueueLatestListenTogetherHostTrackOperation({
            action: "previous",
        });
        applyOptimisticHostTrackSelection(prevIndex);
    }, [
        applyOptimisticHostTrackSelection,
        canCurrentUserControlHostPlayback,
        resolveAdjacentHostTrackIndex,
    ]);
    const syncSetTrack = useCallback(
        (index: number) => {
            const group = activeGroupRef.current;
            if (!canCurrentUserControlHostPlayback(group)) {
                return;
            }

            const state = audioStateRef.current;
            const queueLength = state.queue.length;
            if (queueLength === 0) return;

            const safeIndex = Math.min(Math.max(index, 0), queueLength - 1);
            if (safeIndex === state.currentIndex) return;
            writeOrigin("manual", group?.playback.trackId ?? null);
            enqueueLatestListenTogetherHostTrackOperation({
                action: "set-track",
                index: safeIndex,
            });
            applyOptimisticHostTrackSelection(safeIndex);
        },
        [
            applyOptimisticHostTrackSelection,
            audioStateRef,
            canCurrentUserControlHostPlayback,
        ],
    );
    const syncAddToQueue = useCallback((tracks: QueueTrackInput[]) => {
        listenTogetherSocket.addToQueue(tracks).catch((err) => {
            toast.error(err?.message || "Failed to add to queue");
        });
    }, []);
    const syncRemoveFromQueue = useCallback((index: number) => {
        listenTogetherSocket.removeFromQueue(index).catch((err) => {
            toast.error(err?.message || "Failed to remove from queue");
        });
    }, []);
    const syncClearQueue = useCallback(() => {
        listenTogetherSocket.clearQueue().catch((err) => {
            toast.error(err?.message || "Failed to clear queue");
        });
    }, []);

    // -----------------------------------------------------------------------
    // Context value
    // -----------------------------------------------------------------------

    const value = useMemo<ListenTogetherContextType>(
        () => ({
            activeGroup,
            trackAvailability,
            isInGroup: Boolean(activeGroup),
            isHost,
            canControl: isHost,
            canEditQueue: Boolean(activeGroup),
            isLoading,
            ...connectionState,
            createGroup: createGroupAction,
            joinGroup: joinGroupAction,
            leaveGroup: leaveGroupAction,
            clearError,
            recheckSocketRoute,
            syncPlay,
            syncPause,
            syncSeek,
            syncNext,
            syncPrevious,
            syncSetTrack,
            syncAddToQueue,
            syncRemoveFromQueue,
            syncClearQueue,
        }),
        [
            activeGroup,
            trackAvailability,
            isHost,
            isLoading,
            connectionState,
            createGroupAction,
            joinGroupAction,
            leaveGroupAction,
            clearError,
            recheckSocketRoute,
            syncPlay,
            syncPause,
            syncSeek,
            syncNext,
            syncPrevious,
            syncSetTrack,
            syncAddToQueue,
            syncRemoveFromQueue,
            syncClearQueue,
        ],
    );

    return (
        <ListenTogetherContext.Provider value={value}>
            {children}
        </ListenTogetherContext.Provider>
    );
}

/**
 * Executes useListenTogether.
 */
export function useListenTogether(): ListenTogetherContextType {
    const context = useContext(ListenTogetherContext);
    if (!context) {
        throw new Error(
            "useListenTogether must be used within a ListenTogetherProvider",
        );
    }
    return context;
}
