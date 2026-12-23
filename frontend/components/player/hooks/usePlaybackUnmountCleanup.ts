import { useEffect } from "react";
import { setPlaybackAutoRestartSuppressed } from "@/lib/audio-engine/playbackAdvanceOrigin";
import { clearPendingTrackStart } from "@/lib/audio/pendingTrackStart";
import {
    retirePlaybackLoad,
    type PlaybackLoadCleanup,
} from "./playbackLoadTransition";

/** Releases every orchestrator-owned timer and listener. */
export function usePlaybackUnmountCleanup({
    refs,
    clearPendingTrackErrorSkip,
    clearStartupPlaybackRecovery,
    clearTransientTrackRecovery,
}: PlaybackLoadCleanup): void {
    const { progressSaveIntervalRef, lastPreloadedTrackIdRef } = refs;

    // The pending start outlives the player, and sign-in keeps the page.
    useEffect(() => clearPendingTrackStart, []);

    // Cleanup on unmount
    useEffect(() => {
        return () => {
            setPlaybackAutoRestartSuppressed(false);
            retirePlaybackLoad({
                refs,
                clearPendingTrackErrorSkip,
                clearStartupPlaybackRecovery,
                clearTransientTrackRecovery,
            });

            if (progressSaveIntervalRef.current) {
                // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
                clearInterval(progressSaveIntervalRef.current);
            }
            // Clean up preload refs
            lastPreloadedTrackIdRef.current = null;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
    }, [
        clearPendingTrackErrorSkip,
        clearStartupPlaybackRecovery,
        clearTransientTrackRecovery,
    ]);
}
