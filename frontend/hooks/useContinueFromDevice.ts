import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { useAudioControls } from "@/lib/audio-controls-context";
import { useAudioState } from "@/lib/audio-state-context";
import {
    buildContinuePreview,
    type ContinuePreview,
} from "@/lib/audio/continuePlan";
import {
    captureRestoreRequest,
    type RestoreRequestStatus,
} from "@/lib/audio/restoreRequest";
import { useListenTogether } from "@/lib/listen-together-context";
import { usePlaybackStorage } from "@/lib/playbackStorage";
import { useLatestRef } from "./useLatestRef";

/** What the continue dialog shows. */
export type ContinueView =
    | { kind: "loading" | "none" | "stale" | "unsupported" }
    | { kind: "group" | "error" }
    | { kind: "ready"; preview: ContinuePreview };

async function lookUp(signal: AbortSignal): Promise<ContinueView> {
    try {
        const result = await api.getPlaybackContinuation(signal);
        return result.status === "available"
            ? { kind: "ready", preview: buildContinuePreview(result.snapshot) }
            : { kind: result.status };
    } catch {
        return { kind: "error" };
    }
}

/** A view is only valid with the request that produced it. */
interface CompletedLookup {
    view: ContinueView;
    check: () => RestoreRequestStatus;
}

/** Look up another device's queue and restore it while no newer choice replaces the request. */
export function useContinueFromDevice(onClose: () => void) {
    const { restoreQueue } = useAudioControls();
    const { isInGroup, isLoading: isGroupLoading } = useListenTogether();
    const { isCurrent } = usePlaybackStorage();
    const player = useLatestRef(useAudioState());
    const inGroup = useLatestRef(isInGroup);
    const close = useLatestRef(onClose);
    const [attempt, setAttempt] = useState(0);
    const [completed, setCompleted] = useState<CompletedLookup | null>(null);

    useEffect(() => {
        if (isGroupLoading || isInGroup) return;
        const controller = new AbortController();
        // The request belongs to the account, queue and group that exist before the lookup.
        const check = captureRestoreRequest({
            isCurrentAccount: isCurrent,
            isInGroup: () => inGroup.current,
            readPlayer: () => player.current,
        });
        void lookUp(controller.signal).then((next) => {
            if (controller.signal.aborted) return;
            const status = check();
            if (status === "superseded") close.current();
            else
                setCompleted({
                    view: status === "group" ? { kind: "group" } : next,
                    check,
                });
        });
        return () => {
            controller.abort();
            // A group change or retry needs its own completed lookup.
            setCompleted(null);
        };
    }, [attempt, isGroupLoading, isInGroup, isCurrent, inGroup, player, close]);

    const retry = useCallback(() => setAttempt((previous) => previous + 1), []);

    const confirm = () => {
        if (completed?.view.kind !== "ready") return;
        const { view, check } = completed;
        if (!view.preview.start) return;
        const status = check();
        if (status === "group")
            return setCompleted({ view: { kind: "group" }, check });
        if (status === "current") restoreQueue(view.preview.start.restore);
        onClose();
    };

    const view: ContinueView = isInGroup
        ? { kind: "group" }
        : (completed?.view ?? { kind: "loading" });
    return { view, retry, confirm };
}
