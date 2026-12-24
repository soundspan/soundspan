import type { Job } from "bull";
import { z } from "zod";
import { recordSongSaveDecision } from "../../metrics";
import { SONG_SAVE_PROVIDERS } from "../../metrics/songSaveMetrics";
import { OutdatedSidecarError } from "../../services/download/outdatedSidecar";
import {
    providerDiagnostic,
    type SongDownloadDiagnostic,
} from "../../services/songDownload/songDownloadError";
import { saveFinishedPlay } from "../../services/songSave/saveDecision";
import { logger } from "../../utils/logger";

const log = logger.child("SongSaveProcessor");
const payloadSchema = z.object({
    playId: z.string().min(1),
    provider: z.enum(SONG_SAVE_PROVIDERS),
});

/**
 * Failure of one decision. Bull stores the message next to the play id, so it
 * must not repeat an error text that could name the song or the listener.
 */
export class SongSaveError extends Error {
    constructor(
        readonly reason: string,
        readonly diagnostic: SongDownloadDiagnostic,
    ) {
        super(reason);
        this.name = "SongSaveError";
    }
}

/** Decide whether one finished play adds its song to the library. */
export async function processSongSave(job: Job<unknown>): Promise<void> {
    const { playId } = payloadSchema.parse(job.data);
    try {
        const result = await saveFinishedPlay(playId);
        if (result) recordSongSaveDecision(result.provider, result.outcome);
    } catch (error) {
        const outdated = error instanceof OutdatedSidecarError;
        // An outdated sidecar gives the same answer on every attempt.
        if (outdated) await job.discard();
        throw new SongSaveError(
            outdated
                ? `The ${error.service} sidecar needs an update`
                : "Song save decision failed",
            providerDiagnostic(error),
        );
    }
}

/** Log a failed decision, and count it once Bull gives up. */
export async function settleSongSaveFailure(
    job: Job<unknown>,
    error: Error,
    exhausted: boolean,
): Promise<void> {
    log.warn("A finished play could not be checked for saving", {
        exhausted,
        ...(error instanceof SongSaveError
            ? { reason: error.reason, ...error.diagnostic }
            : {}),
    });
    const payload = payloadSchema.safeParse(job.data);
    if (exhausted && payload.success)
        recordSongSaveDecision(payload.data.provider, "error");
}
