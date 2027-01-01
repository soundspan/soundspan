import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import { audiobookshelfService } from "./audiobookshelf";

interface AudiobookPosition {
    currentTime: number;
    duration: number;
    isFinished: boolean;
}

/**
 * Send a listener's position to Audiobookshelf. The one API key belongs to one
 * person, so only the user named as its owner sends anything. A failure is
 * logged, because the position is already saved in soundspan.
 */
export async function sendProgressToAudiobookshelf(
    userId: string,
    audiobookId: string,
    { currentTime, duration, isFinished }: AudiobookPosition,
): Promise<void> {
    try {
        // Not from the cache: another backend process can have saved a change.
        const settings = await getSystemSettings(true);
        if (settings?.audiobookshelfProgressUserId !== userId) return;
        await audiobookshelfService.updateProgress(
            audiobookId,
            currentTime,
            duration,
            isFinished,
            settings,
        );
        logger.debug("   Progress sent to Audiobookshelf");
    } catch (error) {
        logger.error("Failed to send progress to Audiobookshelf:", error);
    }
}
