import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "@/lib/api";
import { hasApiErrorStatus } from "@/lib/api/core";
import {
    BULK_DOWNLOAD_CONCURRENCY,
    isActiveYouTubeJob,
    mapLimit,
} from "@/lib/youtube-bulk-download";
import type { DownloadHistoryItem } from "./useNotifications";

type Item = Pick<
    DownloadHistoryItem,
    "id" | "subject" | "status" | "metadata" | "cancelAction"
>;
type Outcome =
    | "cancelled"
    | "dismissed"
    | "pending"
    | "retry"
    | "failed"
    | "finished"
    | "shared"
    | "lidarr"
    | "unavailable";
type Result = { source: Item; outcome: Outcome; dismissFailed: boolean };
type Results = Map<string, Result>;

/** Library and sidecar jobs have independent ID spaces, even on the same source. */
export function activityDownloadKey(item: Item) {
    return (
        (item.metadata?.ytSidecarJob === true ? "bulk:" : "library:") + item.id
    );
}

/** An older server may accept DELETE without stopping work. Require a positive capability. */
export function canCancelDownload(item: Item) {
    return (
        item.metadata?.ytSidecarJob === true ||
        item.cancelAction === "cancel" ||
        item.cancelAction === "retry"
    );
}

/** A library job a worker has started. Dismissing it hides it and keeps it running. */
export function isRunningLibraryJob(item: {
    status: string;
    startedAt?: string | null;
}) {
    return (
        item.status === "processing" ||
        (item.status === "pending" && !!item.startedAt)
    );
}

function canDismiss(item: Item) {
    if (item.metadata?.ytSidecarJob === true) return false;
    return (
        isRunningLibraryJob(item) ||
        ["completed", "failed", "exhausted"].includes(item.status)
    );
}

async function requestStop(item: Item): Promise<Outcome> {
    if (item.metadata?.ytSidecarJob === true) {
        const job = await api.cancelYouTubeDownload(item.id);
        if (job?.jobId !== item.id) return "failed";
        if (job.status === "cancelled") return "cancelled";
        if (isActiveYouTubeJob(job)) return "pending";
        return job.status === "completed" || job.status === "failed"
            ? "finished"
            : "failed";
    }
    if (!canCancelDownload(item)) return "failed";
    return libraryStopResult(await api.deleteDownload(item.id));
}

function libraryStopResult(result: unknown): Outcome {
    if (
        !result ||
        typeof result !== "object" ||
        !("success" in result) ||
        result.success !== true ||
        !("status" in result) ||
        ("deleted" in result && result.deleted !== false)
    )
        return "failed";
    if (result.status === "pending" && "deleted" in result) return "pending";
    return result.status === "cancelled" ? "cancelled" : "failed";
}

function stopConflict(error: unknown): Outcome {
    if (
        (!hasApiErrorStatus(error, 409) && !hasApiErrorStatus(error, 503)) ||
        !("data" in error)
    )
        return "failed";
    const data = error.data;
    if (!data || typeof data !== "object" || !("code" in data)) return "failed";
    if (error.status === 503) return data.code === "retry" ? "retry" : "failed";
    switch (data.code) {
        case "finished":
        case "shared":
        case "lidarr":
        case "unavailable":
            return data.code;
        default:
            return "failed";
    }
}

async function performAction(
    item: Item,
    action: "cancel" | "dismiss",
): Promise<Outcome> {
    try {
        if (action === "cancel") return await requestStop(item);
        if (!canDismiss(item)) return "failed";
        const result = await api.clearDownloadFromHistory(item.id);
        return result?.success === true ? "dismissed" : "failed";
    } catch (error) {
        return action === "cancel" && item.metadata?.ytSidecarJob !== true
            ? stopConflict(error)
            : "failed";
    }
}

async function runBatch(
    items: Item[],
    action: "cancel" | "dismiss",
    current: () => boolean,
    atSettlement: (key: string) => Item | undefined,
) {
    const results: Results = new Map();
    await mapLimit(items, BULK_DOWNLOAD_CONCURRENCY, async (item) => {
        if (!current()) return;
        const outcome = await performAction(item, action);
        const key = activityDownloadKey(item);
        // Slower siblings may finish after the next successful poll.
        results.set(key, {
            source: action === "cancel" ? (atSettlement(key) ?? item) : item,
            outcome,
            dismissFailed: action === "dismiss" && outcome === "failed",
        });
    });
    return results;
}

function mergeResults(
    items: Item[],
    previous: Results,
    latest: Results,
): Results {
    const visible = new Set(items.map(activityDownloadKey));
    const results: Results = new Map(
        Array.from(previous).filter(([key]) => visible.has(key)),
    );
    latest.forEach((result, key) => {
        const previousStop = previous.get(key);
        if (result.dismissFailed && previousStop) {
            results.set(key, { ...previousStop, dismissFailed: true });
            return;
        }
        results.set(key, result);
    });
    return results;
}

type Action = "cancel" | "dismiss";
type Refresh = () => Promise<unknown>;
type Batch = {
    items: Item[];
    selected: Item[];
    action: Action;
    refetch: Refresh;
};
type Scope = { userId: string | null };
type Progress = {
    scope: Scope;
    results: Results;
    busy: boolean;
    refreshFailed: boolean;
};

function initialProgress(scope: Scope): Progress {
    return { scope, results: new Map(), busy: false, refreshFailed: false };
}

// A poll can finish during a stop. Only a later poll can supersede its response.
function useActivityRows(scope: Scope) {
    const latest = useRef<{ scope: Scope; rows: Map<string, Item> } | null>(
        null,
    );
    return useMemo(
        () => ({
            observe: (items: Item[]) => {
                const rows = new Map(
                    items.map((item) => [activityDownloadKey(item), item]),
                );
                latest.current = { scope, rows };
            },
            atSettlement: (key: string) =>
                latest.current?.scope === scope
                    ? latest.current.rows.get(key)
                    : undefined,
        }),
        [scope],
    );
}

/** Preserve the running batch and reports across tab switches within one account. */
export function useDownloadBatch(userId: string | null) {
    const scope = useMemo(() => ({ userId }), [userId]);
    const activity = useActivityRows(scope);
    const running = useRef<Scope | null>(null);
    const empty = useMemo(() => initialProgress(scope), [scope]);
    const [state, setState] = useState(empty);
    const run = useCallback(
        async ({ items, selected, action, refetch }: Batch) => {
            if (!scope.userId || !selected.length || running.current === scope)
                return;
            const current = api.captureSession();
            running.current = scope;
            setState((previous) => ({
                ...(previous.scope === scope ? previous : empty),
                busy: true,
                refreshFailed: false,
            }));
            try {
                const latest = await runBatch(
                    selected,
                    action,
                    current,
                    activity.atSettlement,
                );
                if (!current() || running.current !== scope) return;
                setState((previous) => ({
                    ...previous,
                    results: mergeResults(items, previous.results, latest),
                }));
                await refetch();
            } catch {
                if (current() && running.current === scope)
                    setState((previous) => ({
                        ...previous,
                        refreshFailed: true,
                    }));
            } finally {
                if (running.current === scope) {
                    running.current = null;
                    setState((previous) => ({ ...previous, busy: false }));
                }
            }
        },
        [scope, empty, activity],
    );
    const progress = state.scope === scope ? state : empty;
    return useMemo(
        () => ({ ...progress, run, observe: activity.observe }),
        [progress, run, activity],
    );
}

/** Bind an Activity surface to the shared session batch and its own refresh callback. */
export function downloadActionsFor(
    batch: ReturnType<typeof useDownloadBatch>,
    items: Item[],
    refetch: Refresh,
) {
    return {
        ...batch,
        run: (selected: Item[], action: Action) =>
            batch.run({ items, selected, action, refetch }),
    };
}
