import { useCallback, useEffect, type MutableRefObject } from "react";
import type { AudioControlsContextType } from "@/lib/audio-controls-types";
import { useProviderStatus } from "@/hooks/useProviderStatus";
import { isRemoteProviderConnected } from "@/lib/providerStatus";
import { getListenTogetherSessionSnapshot } from "@/lib/listen-together-session";
import { AUTO_MATCH_VIBE_RETRY_COOLDOWN_MS } from "@/lib/audio-engine/audioPlaybackOrchestratorConstants";
import { isServerUnreachable } from "@/lib/deviceLibrary/connection";
import { frontendLogger as sharedFrontendLogger } from "@/lib/logger";
import type { PlaybackOrchestratorRefs } from "./usePlaybackOrchestratorRefs";

/** Keeps the YouTube Music authentication snapshot current. */
export function useYtMusicAuth(
    ytMusicAuthenticatedRef: MutableRefObject<boolean>,
): void {
    const { status } = useProviderStatus("youtube");
    const connected = isRemoteProviderConnected(status, true);
    useEffect(() => {
        ytMusicAuthenticatedRef.current = connected;
        return () => {
            ytMusicAuthenticatedRef.current = false;
        };
    }, [connected, ytMusicAuthenticatedRef]);
}

interface UseAutoMatchVibeOptions {
    refs: PlaybackOrchestratorRefs;
    startVibeMode: AudioControlsContextType["startVibeMode"];
}

/** Returns the existing deduplicated automatic Vibe request callback. */
export function useAutoMatchVibe({
    refs,
    startVibeMode,
}: UseAutoMatchVibeOptions) {
    const {
        autoMatchVibePromiseRef,
        autoMatchVibeTrackIdRef,
        autoMatchVibeLastAttemptAtRef,
    } = refs;

    const requestAutoMatchVibe = useCallback(
        (
            seedTrackId: string | null,
            options?: { force?: boolean },
        ): Promise<boolean> => {
            if (!seedTrackId || isServerUnreachable()) {
                return Promise.resolve(false);
            }
            if (getListenTogetherSessionSnapshot()?.groupId) {
                return Promise.resolve(false);
            }

            if (autoMatchVibePromiseRef.current) {
                if (autoMatchVibeTrackIdRef.current === seedTrackId) {
                    return autoMatchVibePromiseRef.current;
                }
                return Promise.resolve(false);
            }

            const now = Date.now();
            if (
                !options?.force &&
                autoMatchVibeTrackIdRef.current === seedTrackId &&
                now - autoMatchVibeLastAttemptAtRef.current <
                    AUTO_MATCH_VIBE_RETRY_COOLDOWN_MS
            ) {
                return Promise.resolve(false);
            }

            autoMatchVibeTrackIdRef.current = seedTrackId;
            autoMatchVibeLastAttemptAtRef.current = now;

            const request = startVibeMode({ automatic: true })
                .then((result) => result.success && result.trackCount > 0)
                .catch((error) => {
                    sharedFrontendLogger.error(
                        "[AudioPlaybackOrchestrator] Auto Match Vibe request failed:",
                        error,
                    );
                    return false;
                })
                .finally(() => {
                    autoMatchVibePromiseRef.current = null;
                });

            autoMatchVibePromiseRef.current = request;
            return request;
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps -- Preserve the relocated ref access and original hook scheduling.
        [startVibeMode],
    );

    return requestAutoMatchVibe;
}
