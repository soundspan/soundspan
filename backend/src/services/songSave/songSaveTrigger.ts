import type { Play } from "@prisma/client";
import { config } from "../../config";
import type { SongSaveProvider } from "../../metrics/songSaveMetrics";
import { redisFailureReason } from "../../utils/ioredisErrors";
import { logger } from "../../utils/logger";
import { prismaErrorSummary } from "../../utils/prismaErrors";
import { getSystemSettings } from "../../utils/systemSettings";
import { isSavingRequested } from "./savePolicy";
import { SONG_SAVE_JOB_NAME, type SongSavePayload } from "./songSaveJob";

const log = logger.child("SongSaveTrigger");

const PROVIDERS: Partial<Record<Play["source"], SongSaveProvider>> = {
    TIDAL: "tidal",
    YOUTUBE_MUSIC: "youtube",
};

async function queueFinishedPlay(
    playId: string,
    provider: SongSaveProvider,
): Promise<void> {
    if (!isSavingRequested(provider, await getSystemSettings())) return;
    const { songDownloadQueue } = await import("../../workers/queues");
    const payload: SongSavePayload = { playId, provider };
    await songDownloadQueue.add(SONG_SAVE_JOB_NAME, payload, {
        jobId: `songsave:${playId}`,
        removeOnComplete: true,
    });
}

/**
 * Hand a finished provider play to the worker. Returns at once and never
 * throws, so saving cannot delay or fail the listener's request.
 */
export function saveFinishedPlayIsolated(
    play: Pick<Play, "id" | "source">,
): void {
    const provider = PROVIDERS[play.source];
    if (!provider || !config.features.requests) return;
    void queueFinishedPlay(play.id, provider).catch((error: unknown) => {
        log.warn(
            "A finished play could not be queued for saving",
            prismaErrorSummary(error) ?? { reason: redisFailureReason(error) },
        );
    });
}
