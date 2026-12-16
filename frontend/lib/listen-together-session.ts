"use client";

import {
    listenTogetherSocket,
    type ListenTogetherAckError,
} from "./listen-together-socket";
import { frontendLogger } from "./logger";
import {
    createLatestAsyncOperationState,
    enqueueLatestAsyncOperation,
} from "./latest-async-operation";

export const LISTEN_TOGETHER_SESSION_STORAGE_KEY =
    "soundspan_listen_together_session";
export const LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY =
    "soundspan_listen_together_membership_pending";

export interface ListenTogetherSessionSnapshot {
    groupId: string;
    isHost: boolean;
    playback: {
        isPlaying: boolean;
        positionMs: number;
        serverTime: number;
        currentIndex: number;
    };
}

export interface ListenTogetherOptimisticTrackSelectionPolicy {
    resetPersistedTrackStartPosition: boolean;
    guardRemoteApply: boolean;
}

export type ListenTogetherHostTrackOperation =
    | { action: "next" }
    | { action: "previous" }
    | { action: "set-track"; index: number };

interface QueuedHostTrackOperation {
    operation: ListenTogetherHostTrackOperation;
    conflictRetryCount: number;
    isCurrent: () => boolean;
}

const HOST_TRACK_OPERATION_CONFLICT_RECOVERY_MAX_RETRIES = 12;
const log = frontendLogger.child("ListenTogetherSession");
const LISTEN_TOGETHER_OPTIMISTIC_TRACK_SELECTION_POLICY: ListenTogetherOptimisticTrackSelectionPolicy =
    Object.freeze({
        resetPersistedTrackStartPosition: false,
        guardRemoteApply: true,
    });

const listenTogetherHostTrackOperationState =
    createLatestAsyncOperationState<QueuedHostTrackOperation>();
let latestHostTrackOperationGeneration = 0;
let inMemorySessionSnapshot: ListenTogetherSessionSnapshot | null = null;
let inMemoryMembershipPending = false;

const isWindowUnavailable = (): boolean => typeof window === "undefined";

/**
 * Executes getListenTogetherOptimisticTrackSelectionPolicy.
 */
export function getListenTogetherOptimisticTrackSelectionPolicy(): ListenTogetherOptimisticTrackSelectionPolicy {
    return LISTEN_TOGETHER_OPTIMISTIC_TRACK_SELECTION_POLICY;
}

function runListenTogetherHostTrackOperation(
    queuedOperation: QueuedHostTrackOperation,
): Promise<void> {
    if (!queuedOperation.isCurrent()) {
        return Promise.resolve();
    }

    const operation = queuedOperation.operation;
    if (operation.action === "next") {
        return listenTogetherSocket.next();
    }
    if (operation.action === "previous") {
        return listenTogetherSocket.previous();
    }
    return listenTogetherSocket.setTrack(operation.index);
}

function parseSessionSnapshot(
    raw: string | null,
): ListenTogetherSessionSnapshot | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw) as ListenTogetherSessionSnapshot;
        if (
            !parsed ||
            typeof parsed.groupId !== "string" ||
            typeof parsed.isHost !== "boolean" ||
            !parsed.playback ||
            typeof parsed.playback.isPlaying !== "boolean" ||
            typeof parsed.playback.positionMs !== "number" ||
            typeof parsed.playback.serverTime !== "number" ||
            typeof parsed.playback.currentIndex !== "number"
        ) {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

/**
 * Executes getListenTogetherSessionSnapshot.
 */
export function getListenTogetherSessionSnapshot(): ListenTogetherSessionSnapshot | null {
    if (isWindowUnavailable()) return inMemorySessionSnapshot;
    try {
        const raw = window.localStorage.getItem(
            LISTEN_TOGETHER_SESSION_STORAGE_KEY,
        );
        const parsed = parseSessionSnapshot(raw);
        if (parsed || raw === null) {
            inMemorySessionSnapshot = parsed;
            return parsed;
        }

        inMemorySessionSnapshot = null;
        return null;
    } catch {
        return inMemorySessionSnapshot;
    }
}

/**
 * Executes setListenTogetherSessionSnapshot.
 */
export function setListenTogetherSessionSnapshot(
    snapshot: ListenTogetherSessionSnapshot | null,
): void {
    inMemorySessionSnapshot = snapshot;
    if (isWindowUnavailable()) return;
    try {
        if (!snapshot) {
            window.localStorage.removeItem(LISTEN_TOGETHER_SESSION_STORAGE_KEY);
            return;
        }
        window.localStorage.setItem(
            LISTEN_TOGETHER_SESSION_STORAGE_KEY,
            JSON.stringify(snapshot),
        );
    } catch {
        // Ignore storage failures
    }
}

/**
 * Executes isListenTogetherMembershipPending.
 */
export function isListenTogetherMembershipPending(): boolean {
    if (isWindowUnavailable()) return inMemoryMembershipPending;
    try {
        const pending =
            window.localStorage.getItem(
                LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY,
            ) === "1";
        inMemoryMembershipPending = pending;
        return pending;
    } catch {
        return inMemoryMembershipPending;
    }
}

/**
 * Executes setListenTogetherMembershipPending.
 */
export function setListenTogetherMembershipPending(pending: boolean): void {
    inMemoryMembershipPending = pending;
    if (isWindowUnavailable()) return;
    try {
        if (pending) {
            window.localStorage.setItem(
                LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY,
                "1",
            );
            return;
        }
        window.localStorage.removeItem(
            LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY,
        );
    } catch {
        // Ignore storage failures
    }
}

/**
 * Executes isListenTogetherActiveOrPending.
 */
export function isListenTogetherActiveOrPending(): boolean {
    const snapshot = getListenTogetherSessionSnapshot();
    if (snapshot?.groupId) {
        return true;
    }
    return isListenTogetherMembershipPending();
}

/**
 * Executes resolveListenTogetherFollowerGroupId.
 */
export function resolveListenTogetherFollowerGroupId(
    snapshot: ListenTogetherSessionSnapshot | null | undefined,
): string | null {
    if (!snapshot?.groupId || snapshot.isHost) {
        return null;
    }
    return snapshot.groupId;
}

/**
 * Executes requestListenTogetherGroupResync.
 */
export async function requestListenTogetherGroupResync(
    groupId?: string | null,
): Promise<void> {
    const targetGroupId = groupId ?? listenTogetherSocket.activeGroupId;
    if (!targetGroupId) {
        return;
    }

    await listenTogetherSocket.joinGroup(targetGroupId);
}

/** Return whether a resync rejection proves that group membership is gone. */
export function isTerminalListenTogetherMembershipError(
    error: unknown,
): boolean {
    if (!(error instanceof Error)) return false;
    const { code }: ListenTogetherAckError = error;
    return code === "NOT_MEMBER" || code === "NOT_FOUND";
}

/** Starts a bounded group resync and reports any terminal failure. */
export function scheduleListenTogetherGroupResync(
    groupId?: string | null,
): void {
    void requestListenTogetherGroupResync(groupId).catch((error) => {
        log.warn("Group resync failed", { error });
    });
}

function isRetryableConflictError(
    error: unknown,
): error is ListenTogetherAckError {
    if (!(error instanceof Error)) return false;
    const { code, retryable, transient }: ListenTogetherAckError = error;
    return code === "CONFLICT" && (retryable === true || transient === true);
}

function resolveConflictRetryDelayMs(error: ListenTogetherAckError): number {
    if (
        typeof error.retryAfterMs === "number" &&
        Number.isFinite(error.retryAfterMs) &&
        error.retryAfterMs > 0
    ) {
        return Math.min(1500, Math.max(50, Math.floor(error.retryAfterMs)));
    }
    return 120;
}

function enqueueHostTrackOperation(operation: QueuedHostTrackOperation): void {
    enqueueLatestAsyncOperation(
        listenTogetherHostTrackOperationState,
        operation,
        runListenTogetherHostTrackOperation,
        { onError: recoverHostTrackOperation },
    );
}

async function recoverHostTrackOperation(
    error: unknown,
    failed: QueuedHostTrackOperation,
): Promise<void> {
    if (!failed.isCurrent() || !listenTogetherSocket.hasActiveGroup) return;
    if (
        isRetryableConflictError(error) &&
        failed.conflictRetryCount <
            HOST_TRACK_OPERATION_CONFLICT_RECOVERY_MAX_RETRIES
    ) {
        setTimeout(() => {
            if (failed.isCurrent()) {
                enqueueHostTrackOperation({
                    ...failed,
                    conflictRetryCount: failed.conflictRetryCount + 1,
                });
            }
        }, resolveConflictRetryDelayMs(error));
        return;
    }
    try {
        await requestListenTogetherGroupResync();
    } catch {
        // The group connection callbacks report recovery failures.
    }
}

/** Only the host's newest selection may run or recover within its original group membership. */
export function enqueueLatestListenTogetherHostTrackOperation(
    operation: ListenTogetherHostTrackOperation,
): void {
    const isMember = listenTogetherSocket.captureMembership();
    const generation = ++latestHostTrackOperationGeneration;
    enqueueHostTrackOperation({
        operation,
        conflictRetryCount: 0,
        isCurrent: () =>
            generation === latestHostTrackOperationGeneration && isMember(),
    });
}
