import { logger } from "../utils/logger";
import { buildSafeAudiobookCoverUrl } from "./audiobookCoverProxy";
import { resolveAudiobookshelfCredentials } from "./audiobookshelfCredentials";

/** A cover URL and the API key of the same Audiobookshelf server. */
export interface AudiobookCoverSource {
    url: string;
    apiKey: string;
}

/**
 * Resolves the Audiobookshelf URL and API key for a stored cover path as one
 * pair. Returns `null` without usable credentials or for an unsafe path.
 */
export async function resolveAudiobookCoverSource(
    audiobookId: string,
    coverPath: string,
): Promise<AudiobookCoverSource | null> {
    const resolved = await resolveAudiobookshelfCredentials();
    if (!resolved.ok) {
        logger.debug("Audiobook cover unavailable", {
            audiobookId,
            reason: resolved.reason,
        });
        return null;
    }
    const { baseUrl, apiKey } = resolved.credentials;
    const url = buildSafeAudiobookCoverUrl(coverPath, baseUrl);
    if (!url) {
        logger.warn("Blocked unsafe audiobook cover path", {
            audiobookId,
            coverPath,
        });
        return null;
    }
    return { url, apiKey };
}
