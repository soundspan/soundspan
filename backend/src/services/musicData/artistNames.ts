/** Corrects how an artist name is written before a download searches for it. */
import { logger } from "../../utils/logger";
import { withinBudget } from "../../utils/withTimeout";
import { lastFmService } from "../lastfm";
import { LastFmAccessError } from "../lastfmAccess";
import { findDeezerArtist } from "./deezerArtists";

/** Time that a download request waits for a better spelling. */
const SPELLING_WAIT_MS = 3000;

/** The usual spelling of an artist name. */
export interface ArtistCorrection {
    corrected: boolean;
    canonicalName: string;
    mbid?: string;
}

/**
 * Deezer knows accents, case and punctuation of a name. It does not repair
 * typing errors, because a guess could download another artist.
 */
async function readDeezerSpelling(
    name: string,
): Promise<ArtistCorrection | null> {
    const artist = await findDeezerArtist(name);
    if (!artist) return null;
    return {
        corrected: artist.name.toLowerCase() !== name.toLowerCase(),
        canonicalName: artist.name,
    };
}

/** Correct an artist name. Null when nobody knows it or the lookup fails. */
export async function getArtistCorrection(
    name: string,
): Promise<ArtistCorrection | null> {
    try {
        return await lastFmService.lookUpArtistCorrection(name);
    } catch (error) {
        if (!(error instanceof LastFmAccessError))
            logger.warn("Last.fm artist correction failed", { error });
    }
    try {
        return await withinBudget(
            () => readDeezerSpelling(name),
            Date.now() + SPELLING_WAIT_MS,
        );
    } catch (error) {
        logger.warn("Deezer artist spelling lookup failed", { error });
        return null;
    }
}
