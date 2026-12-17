"use client";

import { useLayoutEffect } from "react";
import { Download, Music, Disc } from "lucide-react";
import { cn } from "@/utils/cn";
import { formatRelativeTime } from "@/utils/formatTime";
import { GradientSpinner } from "../ui/GradientSpinner";
import {
    useActiveDownloads,
    type DownloadHistoryItem,
} from "@/hooks/useNotifications";
import {
    activityDownloadKey,
    canCancelDownload,
    downloadActionsFor,
    isRunningLibraryJob,
} from "@/hooks/useDownloadActions";
import { useDownloadContext } from "@/lib/download-context";

interface ActiveDownloadsTabProps {
    downloads?: DownloadHistoryItem[];
    loading?: boolean;
    refreshFailed?: boolean;
    refetch?: () => Promise<unknown>;
    queryEnabled?: boolean;
}

type Actions = ReturnType<typeof downloadActionsFor>;
type Item = DownloadHistoryItem;

function sourceColor(source: unknown) {
    switch (source) {
        case "lidarr":
            return "text-ai-hover";
        case "tidal":
            return "text-cyan-400";
        case "youtube":
            return "text-red-400";
        default:
            return "text-teal-400";
    }
}

function DownloadDetails({ item }: { item: Item }) {
    const Icon = item.type === "album" ? Disc : Music;
    const text = item.metadata?.statusText;
    return (
        <div className="flex items-center gap-x-2 gap-y-1 mt-1 flex-wrap text-xs text-white/60">
            <span
                className={cn(
                    "font-medium capitalize",
                    item.status === "processing"
                        ? "text-blue-400"
                        : "text-yellow-400",
                )}
            >
                {item.status}
            </span>
            {typeof text === "string" && text && (
                <span
                    className={cn(
                        "font-medium break-words",
                        sourceColor(item.metadata?.currentSource),
                    )}
                >
                    {text}
                </span>
            )}
            <span className="capitalize flex items-center gap-1">
                <Icon aria-hidden className="w-3 h-3" />
                {item.type}
            </span>
            <span>
                {formatRelativeTime(item.createdAt, {
                    justNowLabel: "Just started",
                    suffix: "",
                })}
            </span>
        </div>
    );
}

function guidance(item: Item) {
    if (item.cancelAction === "finished")
        return "The provider finished. Waiting for the library update.";
    if (item.cancelAction === "lidarr")
        return "Manage in Lidarr. Dismissing keeps the transfer running.";
    if (item.cancelAction === "shared")
        return "Another job or approved request needs this download.";
    if (item.cancelAction === "retry")
        return "Cancellation unconfirmed for " + item.subject + ".";
    if (isRunningLibraryJob(item))
        return "Dismissing keeps the transfer running.";
    return "Cancellation unavailable.";
}

type RowProps = { item: Item; actions: Actions };

function RowActions({ item, actions }: RowProps) {
    const cancel = canCancelDownload(item);
    const dismiss =
        isRunningLibraryJob(item) && item.metadata?.ytSidecarJob !== true;
    const retry = item.cancelAction === "retry";
    if (!cancel && !dismiss) return null;
    const buttonStyle =
        "min-h-9 px-1 text-xs text-white/80 hover:text-red-400 disabled:opacity-50";
    return (
        <div className="flex shrink-0 flex-col items-end">
            {cancel && (
                <button
                    type="button"
                    onClick={() => void actions.run([item], "cancel")}
                    disabled={actions.busy}
                    className={buttonStyle}
                    aria-label={
                        (retry ? "Retry cancellation for " : "Cancel ") +
                        item.subject
                    }
                >
                    {retry ? "Retry cancellation" : "Cancel"}
                </button>
            )}
            {dismiss && (
                <button
                    type="button"
                    onClick={() => void actions.run([item], "dismiss")}
                    disabled={actions.busy}
                    className={buttonStyle}
                    aria-label={"Dismiss " + item.subject}
                >
                    Dismiss
                </button>
            )}
        </div>
    );
}

function RowStatus({ item, actions }: RowProps) {
    const bulk = item.metadata?.ytSidecarJob === true;
    const pending =
        item.cancelAction === "pending" ||
        (bulk &&
            actions.results.get(activityDownloadKey(item))?.outcome ===
                "pending");
    if (pending)
        return (
            <p role="status" className="mt-1 text-xs text-yellow-400">
                Cancellation pending
            </p>
        );
    if (bulk || (!isRunningLibraryJob(item) && canCancelDownload(item)))
        return null;
    return (
        <p
            className="mt-1 text-xs text-white/70 break-words"
            role={item.cancelAction === "retry" ? "alert" : undefined}
        >
            {guidance(item)}
        </p>
    );
}

function DownloadRow({ item, actions }: RowProps) {
    return (
        <li className="px-3 py-3 flex items-start gap-3 border-b border-white/5">
            <GradientSpinner size="sm" className="mt-1 shrink-0" />
            <div className="flex-1 min-w-0">
                <p
                    className="text-sm font-medium text-white truncate"
                    title={item.subject}
                >
                    {item.subject}
                </p>
                <DownloadDetails item={item} />
                <RowStatus item={item} actions={actions} />
            </div>
            <RowActions item={item} actions={actions} />
        </li>
    );
}

function feedbackFor(items: Item[], actions: Actions) {
    const visible = new Map(
        items.map((item) => [activityDownloadKey(item), item]),
    );
    const failed: string[] = [];
    const dismissals: string[] = [];
    const finished: string[] = [];
    actions.results.forEach(({ outcome, source, dismissFailed }, key) => {
        const item = visible.get(key);
        if (!item && outcome === "finished") finished.push(source.subject);
        if (!item) return;
        if (dismissFailed) dismissals.push(item.subject);
        else if (
            outcome === "failed" &&
            canCancelDownload(item) &&
            item.cancelAction !== "retry"
        )
            failed.push(item.subject);
    });
    return { failed, dismissals, finished };
}

function BatchFeedback({
    actions,
    items,
}: {
    actions: Actions;
    items: Item[];
}) {
    const { failed, dismissals, finished } = feedbackFor(items, actions);
    const alert =
        failed.length > 0 || dismissals.length > 0 || actions.refreshFailed;
    return (
        <>
            {alert && (
                <div
                    role="alert"
                    className="px-3 py-2 text-xs text-red-300 break-words"
                >
                    {failed.length > 0 && (
                        <p>
                            Could not confirm the action for {failed.join(", ")}
                            . Check the latest download status.
                        </p>
                    )}
                    {dismissals.length > 0 && (
                        <p>
                            Could not dismiss {dismissals.join(", ")}. Try
                            again.
                        </p>
                    )}
                    {actions.refreshFailed && (
                        <p>
                            Could not refresh downloads. Check progress again.
                        </p>
                    )}
                </div>
            )}
            {finished.length > 0 && (
                <p role="status" className="px-3 py-2 text-xs text-white/80">
                    {finished.join(", ")} already finished before cancellation.
                </p>
            )}
        </>
    );
}

function ActiveHeader({ items, actions }: { items: Item[]; actions: Actions }) {
    const eligible = items.filter(canCancelDownload);
    return (
        <div className="flex items-center justify-between px-3 py-2 border-b border-white/5">
            <span role="status" className="text-xs text-white/70">
                {actions.busy
                    ? "Updating downloads…"
                    : items.length + " active"}
            </span>
            {eligible.length > 0 && (
                <button
                    type="button"
                    onClick={() => void actions.run(eligible, "cancel")}
                    disabled={actions.busy}
                    className="min-h-9 text-xs text-white/80 hover:text-red-400 disabled:opacity-50"
                    title="Cancel only downloads that can be stopped here"
                >
                    Cancel all ({eligible.length})
                </button>
            )}
        </div>
    );
}

function visibleItems(item: Item, actions: Actions): Item[] {
    const result = actions.results.get(activityDownloadKey(item));
    const outcome = result?.outcome;
    if (
        (outcome === "finished" &&
            (result?.source === item ||
                item.metadata?.ytSidecarJob === true)) ||
        outcome === "dismissed" ||
        outcome === "cancelled"
    )
        return [];
    if (
        item.metadata?.ytSidecarJob === true ||
        (!canCancelDownload(item) && item.cancelAction !== "pending")
    )
        return [item];
    if (
        outcome === "pending" &&
        (item.cancelAction === "cancel" || result?.source === item)
    )
        return [{ ...item, cancelAction: "pending" }];
    if (
        result?.source === item &&
        (outcome === "shared" ||
            outcome === "lidarr" ||
            outcome === "retry" ||
            outcome === "unavailable")
    ) {
        return [{ ...item, cancelAction: outcome }];
    }
    return [item];
}

/** Offer only supported stops. Dismissal hides a running library row without stopping work. */
export function ActiveDownloadsTab({
    downloads,
    loading,
    refreshFailed = false,
    refetch,
    queryEnabled = true,
}: ActiveDownloadsTabProps) {
    const query = useActiveDownloads({ enabled: queryEnabled });
    const items = downloads ?? query.downloads;
    const { downloadBatch } = useDownloadContext();
    const { observe } = downloadBatch;
    useLayoutEffect(() => {
        if (queryEnabled) observe(items);
    }, [observe, items, queryEnabled]);
    const actions = downloadActionsFor(
        downloadBatch,
        items,
        refetch ?? query.refetch,
    );
    const stale = refreshFailed || (queryEnabled && !!query.error);
    if (loading ?? query.isLoading) {
        return (
            <div role="status" className="flex justify-center py-8">
                <GradientSpinner />
                <span className="sr-only">Loading downloads</span>
            </div>
        );
    }
    return (
        <DownloadList
            items={items}
            actions={{
                ...actions,
                refreshFailed: actions.refreshFailed || stale,
            }}
        />
    );
}

function DownloadList({ items, actions }: { items: Item[]; actions: Actions }) {
    const visible = items.flatMap((item) => visibleItems(item, actions));
    return (
        <div className="flex flex-col h-full">
            {visible.length > 0 && (
                <ActiveHeader items={visible} actions={actions} />
            )}
            <div className="flex-1 overflow-y-auto">
                <BatchFeedback actions={actions} items={visible} />
                {visible.length === 0 && !actions.refreshFailed && (
                    <div className="flex flex-col items-center py-12 text-center">
                        <Download
                            aria-hidden
                            className="w-8 h-8 text-white/40 mb-3"
                        />
                        <p role="status" className="text-sm text-white/70">
                            No active downloads
                        </p>
                    </div>
                )}
                <ul aria-busy={actions.busy}>
                    {visible.map((item) => (
                        <DownloadRow
                            key={activityDownloadKey(item)}
                            item={item}
                            actions={actions}
                        />
                    ))}
                </ul>
            </div>
        </div>
    );
}
