"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
    formatListenTogetherSocketRouteError,
    listenTogetherSocket,
    type ListenTogetherSocketCallbacks,
} from "@/lib/listen-together-socket";
import {
    LT_DISCONNECT_GRACE_MS,
    resolveConnectionEvent,
    type ListenTogetherConnectionDirective,
} from "@/lib/listenTogetherConnectionState";
import { frontendLogger } from "@/lib/logger";

const log = frontendLogger.child("ListenTogetherConnection");

/** Result of the most recent route check shown by the group controls. */
export type SocketRouteStatus = "checking" | "ok" | "failed";

/** Track socket connectivity, delayed disconnects and route probes for one mounted player. */
export function useListenTogetherConnection() {
    const [isConnected, setIsConnected] = useState(false);
    const [hasConnectedOnce, setHasConnectedOnce] = useState(false);
    const [reconnectAttempt, setReconnectAttempt] = useState(0);
    const [error, setError] = useState<string | null>(null);
    const [socketRouteStatus, setSocketRouteStatus] =
        useState<SocketRouteStatus>("checking");
    const [socketRouteError, setSocketRouteError] = useState<string | null>(
        null,
    );
    const hasEverConnectedRef = useRef(false);
    const awaitingInitialStateRef = useRef(true);
    const routeRecheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
        null,
    );
    const pendingReconnectAudioRecoveryRef = useRef(false);
    /** Grace period before flipping the connection indicator to disconnected. */
    const disconnectGraceTimerRef = useRef<ReturnType<
        typeof setTimeout
    > | null>(null);
    const mountedRef = useRef(false);
    const connectionVersion = useRef(0);

    const clearGraceTimer = useCallback(() => {
        if (disconnectGraceTimerRef.current) {
            clearTimeout(disconnectGraceTimerRef.current);
            disconnectGraceTimerRef.current = null;
        }
    }, []);
    const clearRouteRecheck = useCallback(() => {
        if (routeRecheckTimerRef.current) {
            clearTimeout(routeRecheckTimerRef.current);
            routeRecheckTimerRef.current = null;
        }
    }, []);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            clearGraceTimer();
            clearRouteRecheck();
        };
    }, [clearGraceTimer, clearRouteRecheck]);

    const resetConnection = useCallback(() => {
        // A route check belongs to the lobby too. Only retire the group indicator.
        clearGraceTimer();
        hasEverConnectedRef.current = false;
        awaitingInitialStateRef.current = true;
        pendingReconnectAudioRecoveryRef.current = false;
        setHasConnectedOnce(false);
        setIsConnected(false);
        setReconnectAttempt(0);
    }, [clearGraceTimer]);

    const validateSocketRoute = useCallback(
        async (force: boolean = false): Promise<boolean> => {
            if (!mountedRef.current) return false;
            setSocketRouteStatus("checking");
            const version = connectionVersion.current;
            const probeResult = await listenTogetherSocket.probeRoute(force);
            if (!mountedRef.current) return false;
            // A socket connected after this probe started, so its route is already confirmed.
            if (connectionVersion.current !== version) return true;
            if (probeResult.ok) {
                setSocketRouteStatus("ok");
                setSocketRouteError(null);
                return true;
            }

            const message = formatListenTogetherSocketRouteError(probeResult);
            setSocketRouteStatus("failed");
            setSocketRouteError(message);
            return false;
        },
        [],
    );

    const scheduleRouteRecheck = useCallback(() => {
        if (routeRecheckTimerRef.current) return;
        setSocketRouteStatus("checking");
        routeRecheckTimerRef.current = setTimeout(() => {
            routeRecheckTimerRef.current = null;
            void validateSocketRoute(true);
        }, 1500);
    }, [validateSocketRoute]);
    const updateConnection = useCallback(
        (directive: ListenTogetherConnectionDirective) => {
            if (directive.setIsConnected !== undefined) {
                setIsConnected(directive.setIsConnected);
            }
            if (directive.setHasConnectedOnce) {
                hasEverConnectedRef.current = true;
                setHasConnectedOnce(true);
            }
            if (directive.setReconnectAttempt !== undefined) {
                setReconnectAttempt(directive.setReconnectAttempt);
            }
            if (directive.setSocketRouteStatus === "checking") {
                scheduleRouteRecheck();
            } else if (directive.setSocketRouteStatus === "ok") {
                connectionVersion.current += 1;
                clearRouteRecheck();
                setSocketRouteStatus("ok");
            }
            if (directive.clearSocketRouteError) {
                setSocketRouteError(null);
            }
            if (directive.setError) {
                setError(directive.setError);
            }
            if (directive.markAwaitingInitialState) {
                awaitingInitialStateRef.current = true;
            }
            if (directive.markPendingAudioRecovery) {
                pendingReconnectAudioRecoveryRef.current = true;
            }
            if (directive.validateRoute) {
                void validateSocketRoute(true);
            }
        },
        [clearRouteRecheck, scheduleRouteRecheck, validateSocketRoute],
    );
    const applyConnectionDirective = useCallback(
        (directive: ListenTogetherConnectionDirective): void => {
            if (directive.clearGraceTimer) clearGraceTimer();
            if (directive.armGraceTimer && !disconnectGraceTimerRef.current) {
                const cause = directive.armGraceTimer;
                disconnectGraceTimerRef.current = setTimeout(() => {
                    disconnectGraceTimerRef.current = null;
                    updateConnection(
                        resolveConnectionEvent({
                            type: "grace-expired",
                            cause,
                        }),
                    );
                }, LT_DISCONNECT_GRACE_MS);
            }
            updateConnection(directive);
        },
        [clearGraceTimer, updateConnection],
    );

    const connectionEvents = useMemo(
        () =>
            ({
                onConnect: () => {
                    applyConnectionDirective(
                        resolveConnectionEvent({ type: "connect" }),
                    );
                },
                onReconnect: () => {
                    applyConnectionDirective(
                        resolveConnectionEvent({ type: "reconnect" }),
                    );
                },
                onReconnectAttempt: (attempt) => {
                    applyConnectionDirective(
                        resolveConnectionEvent({
                            type: "reconnect-attempt",
                            attempt,
                        }),
                    );
                },
                onReconnectError: (err) => {
                    log.error("Reconnect error", err.message);
                },
                onReconnectFailed: () => {
                    applyConnectionDirective(
                        resolveConnectionEvent({ type: "reconnect-failed" }),
                    );
                },
                onDisconnect: () => {
                    applyConnectionDirective(
                        resolveConnectionEvent({ type: "disconnect" }),
                    );
                },
                onError: (err) => {
                    log.error("Socket error", err.message);
                    const isRouteSensitiveError =
                        err.message.includes("xhr poll error") ||
                        err.message.includes("websocket error") ||
                        err.message.includes("transport error");
                    if (isRouteSensitiveError) scheduleRouteRecheck();
                },
            }) satisfies Partial<ListenTogetherSocketCallbacks>,
        [applyConnectionDirective, scheduleRouteRecheck],
    );

    const resetRoute = useCallback(() => {
        clearRouteRecheck();
        setSocketRouteStatus("ok");
        setSocketRouteError(null);
    }, [clearRouteRecheck]);
    const connectionState = useMemo(
        () => ({
            isConnected,
            hasConnectedOnce,
            reconnectAttempt,
            error,
            socketRouteStatus,
            socketRouteError,
            canUseListenTogether: socketRouteStatus === "ok",
        }),
        [
            isConnected,
            hasConnectedOnce,
            reconnectAttempt,
            error,
            socketRouteStatus,
            socketRouteError,
        ],
    );
    return {
        connectionState,
        resetRoute,
        setError,
        validateSocketRoute,
        resetConnection,
        hasEverConnectedRef,
        awaitingInitialStateRef,
        pendingReconnectAudioRecoveryRef,
        connectionEvents,
        mountedRef,
    };
}
