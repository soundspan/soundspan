import { api } from "@/lib/api";
import { frontendLogger } from "@/lib/logger";
import { createPlayRecorder, type PlayTransport } from "./playRecorder";
import { createPlayTracker } from "./playTracker";

const apiPlayTransport: PlayTransport = {
    start: ({ playId, startedAt, track }, isLate) =>
        api.logPlay({
            ...track,
            playId,
            ...(isLate ? { playedAt: startedAt.toISOString() } : {}),
        }),
    complete: ({ playId }) => api.completePlay(playId),
    recordCompleted: ({ playId, startedAt, track }) =>
        api.logPlay({
            ...track,
            playId,
            playedAt: startedAt.toISOString(),
            completed: true,
        }),
};

/** Play tracker of the single web player, shared by the player hooks. */
export const playTracker = createPlayTracker(
    createPlayRecorder({
        transport: apiPlayTransport,
        captureSession: () => api.captureSession(),
        onFailure: (stage) =>
            frontendLogger
                .child("PlayRecorder")
                .warn("Play could not be recorded", { stage }),
    }),
);
