"use client";

import { Button } from "@/components/ui/Button";
import { Skeleton } from "@/components/ui/Skeleton";

const SKELETON = "motion-reduce:animate-none";

/** Placeholder with the outline of the statistics. */
export function StatisticsSkeleton() {
    return (
        <div role="status" className="space-y-6">
            <span className="sr-only">Loading statistics</span>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                {["a", "b", "c", "d", "e"].map((key) => (
                    <Skeleton key={key} className={`h-20 ${SKELETON}`} />
                ))}
            </div>
            <Skeleton className={`h-48 w-full ${SKELETON}`} />
            <Skeleton className={`h-64 w-full ${SKELETON}`} />
        </div>
    );
}

interface LoadErrorProps {
    message: string;
    isRetrying: boolean;
    onRetry: () => void;
}

/** Failed read with a way to try again. */
export function LoadError({ message, isRetrying, onRetry }: LoadErrorProps) {
    return (
        <div
            role="alert"
            className="rounded-lg border border-red-500/20 bg-surface-raised p-6"
        >
            <p className="text-sm text-red-300">{message}</p>
            <Button
                className="mt-3 min-h-10"
                onClick={onRetry}
                isLoading={isRetrying}
            >
                Retry
            </Button>
        </div>
    );
}

/** Failed refresh of data that stays on the page. Renders nothing otherwise. */
export function RefreshError(
    props: Omit<LoadErrorProps, "message"> & { error: unknown },
) {
    if (!props.error) return null;
    return (
        <LoadError
            message="Could not refresh. This page may be out of date."
            isRetrying={props.isRetrying}
            onRetry={props.onRetry}
        />
    );
}

/** Explains a failed statistics read. A server before an update answers 404. */
export function statisticsErrorMessage(error: unknown): string {
    const status = (error as { status?: unknown } | null)?.status;
    return status === 404
        ? "This server cannot compute statistics yet. Try again after its update finishes."
        : "Failed to load your statistics";
}
