import { useCallback, useEffect, useRef, useState } from "react";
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

/** Look up another device's queue and restore it while no newer choice replaces the request. */
export function useContinueFromDevice(onClose: () => void) {
    const { restoreQueue } = useAudioControls();
    const { isInGroup, isLoading: isGroupLoading } = useListenTogether();
    const { isCurrent } = usePlaybackStorage();
    const player = useLatestRef(useAudioState());
    const inGroup = useLatestRef(isInGroup);
    const close = useLatestRef(onClose);
    const check = useRef<() => RestoreRequestStatus>(() => "superseded");
    const [attempt, setAttempt] = useState(0);
    const [view, setView] = useState<ContinueView>({ kind: "loading" });

    useEffect(() => {
        if (isGroupLoading || isInGroup) return;
        const controller = new AbortController();
        // The request belongs to the account, queue and group that exist before the lookup.
        const checkRequest = captureRestoreRequest({
            isCurrentAccount: isCurrent,
            isInGroup: () => inGroup.current,
            readPlayer: () => player.current,
        });
        check.current = checkRequest;
        void lookUp(controller.signal).then((next) => {
            if (controller.signal.aborted) return;
            const status = checkRequest();
            if (status === "superseded") close.current();
            else setView(status === "group" ? { kind: "group" } : next);
        });
        return () => controller.abort();
    }, [attempt, isGroupLoading, isInGroup, isCurrent, inGroup, player, close]);

    const retry = useCallback(() => {
        setView({ kind: "loading" });
        setAttempt((previous) => previous + 1);
    }, []);

    const confirm = () => {
        if (view.kind !== "ready" || !view.preview.start) return;
        const status = check.current();
        if (status === "group") return setView({ kind: "group" });
        if (status === "current") restoreQueue(view.preview.start.restore);
        onClose();
    };

    const shown: ContinueView = isInGroup ? { kind: "group" } : view;
    return { view: shown, retry, confirm };
}
