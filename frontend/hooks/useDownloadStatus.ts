import { useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { DownloadCancelAction } from "@/lib/api/downloads";
import { createFrontendLogger } from "@/lib/logger";
import {
    resolveDownloadErrorBackoffMs,
    resolveDownloadPollDelayMs,
} from "@/hooks/downloadStatusPolling";

const logger = createFrontendLogger("Hooks.useDownloadStatus");

/** Library job summary used by the Activity panel and notifications. */
export interface DownloadJob {
    id: string;
    cancelAction?: DownloadCancelAction;
    type: "artist" | "album";
    subject: string;
    targetMbid: string;
    status: "pending" | "processing" | "completed" | "failed";
    createdAt: string;
    /** Set once a worker has picked the job up, even while it stays pending. */
    startedAt?: string | null;
    completedAt?: string;
    error?: string;
    metadata?: {
        statusText?: string;
        currentSource?: "lidarr" | "soulseek" | "tidal" | "youtube";
        lidarrAttempts?: number;
        soulseekAttempts?: number;
    };
}

/** Last successful account snapshot and current polling health. */
export interface DownloadStatus {
    refreshFailed: boolean;
    activeDownloads: DownloadJob[];
    recentDownloads: DownloadJob[];
    hasActiveDownloads: boolean;
    failedDownloads: DownloadJob[];
}

function classifyDownloads(
    downloads: DownloadJob[],
    now: Date,
): DownloadStatus {
    const fiveMinutesAgo = new Date(now.getTime() - 5 * 60 * 1000);
    const activeDownloads = downloads.filter(
        (job) => job.status === "pending" || job.status === "processing",
    );
    const isRecent = (job: DownloadJob) =>
        new Date(job.completedAt || job.createdAt) > fiveMinutesAgo;
    const recentDownloads = downloads.filter(
        (job) =>
            (job.status === "completed" || job.status === "failed") &&
            isRecent(job),
    );
    const failedDownloads = downloads.filter(
        (job) => job.status === "failed" && isRecent(job),
    );

    return {
        refreshFailed: false,
        activeDownloads,
        recentDownloads,
        hasActiveDownloads: activeDownloads.length > 0,
        failedDownloads,
    };
}

interface DownloadPollingState {
    active: boolean;
    inFlight: boolean;
    refreshQueued: boolean;
    errorCount: number;
    pollTimeout: ReturnType<typeof setTimeout> | null;
    pollingInterval: number;
    publishStatus: (status: DownloadStatus | null) => void;
    poll: () => void;
}

function scheduleDownloadPoll(
    state: DownloadPollingState,
    delayMs: number,
): void {
    if (state.pollTimeout !== null) {
        clearTimeout(state.pollTimeout);
    }
    state.pollTimeout = setTimeout(state.poll, delayMs);
}

function handleDownloadPollError(
    state: DownloadPollingState,
    error: unknown,
): void {
    state.errorCount += 1;
    const backoffDelay = resolveDownloadErrorBackoffMs(
        state.pollingInterval,
        state.errorCount,
    );
    if (!(error instanceof Error) || error.message !== "Too Many Requests") {
        logger.error("Download polling error", {
            errorCount: state.errorCount,
            backoffDelay,
            error,
        });
    }
    state.publishStatus(null);
    scheduleDownloadPoll(state, backoffDelay);
}

function handleDownloadPollSuccess(
    state: DownloadPollingState,
    response: DownloadJob[],
): void {
    state.errorCount = 0;
    const nextStatus = classifyDownloads(response, new Date());
    state.publishStatus(nextStatus);
    if (state.active) {
        scheduleDownloadPoll(
            state,
            resolveDownloadPollDelayMs(
                nextStatus.activeDownloads.length,
                response.length,
            ),
        );
    }
}

async function pollDownloads(state: DownloadPollingState): Promise<void> {
    if (!state.active) return;
    if (state.inFlight) {
        state.refreshQueued = true;
        return;
    }
    state.inFlight = true;
    try {
        const response = await api.getDownloads(50);
        if (state.active && !state.refreshQueued)
            handleDownloadPollSuccess(state, response);
    } catch (error: unknown) {
        if (state.active && !state.refreshQueued)
            handleDownloadPollError(state, error);
    } finally {
        state.inFlight = false;
        if (state.active && state.refreshQueued) {
            state.refreshQueued = false;
            scheduleDownloadPoll(state, 0);
        }
    }
}

function startDownloadPolling(
    pollingInterval: number,
    publishStatus: DownloadPollingState["publishStatus"],
): () => void {
    const state: DownloadPollingState = {
        active: true,
        inFlight: false,
        refreshQueued: false,
        errorCount: 0,
        pollTimeout: null,
        pollingInterval,
        publishStatus,
        poll: () => undefined,
    };
    state.poll = () => void pollDownloads(state);
    const handleStatusChanged = () => {
        if (state.inFlight) {
            state.refreshQueued = true;
            return;
        }
        if (state.active) scheduleDownloadPoll(state, 0);
    };

    state.poll();
    window.addEventListener("download-status-changed", handleStatusChanged);
    return () => {
        state.active = false;
        if (state.pollTimeout !== null) clearTimeout(state.pollTimeout);
        window.removeEventListener(
            "download-status-changed",
            handleStatusChanged,
        );
    };
}

const emptyStatus: DownloadStatus = {
    activeDownloads: [],
    recentDownloads: [],
    failedDownloads: [],
    hasActiveDownloads: false,
    refreshFailed: false,
};

/** Poll one admin session. Hide prior results synchronously while a new account loads. */
export function useDownloadStatus(
    pollingInterval: number = 15000,
    userId: string | null = null,
): DownloadStatus {
    const account = useMemo(() => ({ userId }), [userId]);
    const [snapshot, setSnapshot] = useState({ account, status: emptyStatus });
    useEffect(() => {
        if (!account.userId) return;
        return startDownloadPolling(pollingInterval, (status) => {
            setSnapshot((previous) => {
                const current =
                    previous.account === account
                        ? previous.status
                        : emptyStatus;
                return {
                    account,
                    status: status ?? { ...current, refreshFailed: true },
                };
            });
        });
    }, [pollingInterval, account]);
    return snapshot.account === account ? snapshot.status : emptyStatus;
}
