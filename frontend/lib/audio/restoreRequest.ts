import { api } from "@/lib/api";
import type { useAudioState } from "@/lib/audio-state-context";
import { isListenTogetherActiveOrPending } from "@/lib/listen-together-session";
import { listenTogetherSocket } from "@/lib/listen-together-socket";
import { capturePlaybackIntent } from "@/lib/playback-intent-revision";

/** Whether a restore may still replace the queue. */
export type RestoreRequestStatus = "current" | "superseded" | "group";

interface RestoreOwner {
    isCurrentAccount: () => boolean;
    isInGroup: () => boolean;
    readPlayer: () => Pick<
        ReturnType<typeof useAudioState>,
        "queue" | "isShuffle"
    >;
}

/** Capture the account, group and playback choice that a later restore depends on. */
export function captureRestoreRequest({
    isCurrentAccount,
    isInGroup,
    readPlayer,
}: RestoreOwner): () => RestoreRequestStatus {
    const isCurrentSession = api.captureSession();
    const isSameMembership = listenTogetherSocket.captureMembership();
    const isLatestIntent = capturePlaybackIntent();
    const { queue, isShuffle } = readPlayer();
    return () => {
        if (!isCurrentSession() || !isCurrentAccount()) return "superseded";
        if (
            isInGroup() ||
            listenTogetherSocket.hasActiveGroup ||
            isListenTogetherActiveOrPending()
        )
            return "group";
        const player = readPlayer();
        return isSameMembership() &&
            isLatestIntent() &&
            player.queue === queue &&
            player.isShuffle === isShuffle
            ? "current"
            : "superseded";
    };
}
