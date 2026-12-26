import { z } from "zod";
import { normalizeForExactKey } from "../../utils/artistNormalization";
import { logger } from "../../utils/logger";
import { musicBrainzService } from "../musicbrainz";

const releaseGroup = z.object({
    "artist-credit": z
        .array(
            z.object({
                name: z.string().optional(),
                artist: z.object({ id: z.string().min(1), name: z.string() }),
            }),
        )
        .min(1),
});

/** What MusicBrainz says about the artist of an album. */
export interface AlbumArtist {
    /** True when the album belongs to somebody else. */
    isOther: boolean;
    mbid?: string;
}

/**
 * Check the artist of an album and read the MusicBrainz id. The album search
 * can find an album of another artist, and only Last.fm sends artist ids. The
 * Lidarr cleanup needs the id to keep an artist that was downloaded.
 */
export async function checkAlbumArtist(
    albumMbid: string,
    artistName: string,
): Promise<AlbumArtist> {
    try {
        const reply = releaseGroup.safeParse(
            await musicBrainzService.getReleaseGroup(albumMbid),
        );
        if (!reply.success) return { isOther: false };
        const [{ name, artist }] = reply.data["artist-credit"];
        const wanted = normalizeForExactKey(artistName);
        const isSame = [name ?? "", artist.name].some(
            (known) => normalizeForExactKey(known) === wanted,
        );
        return isSame ? { isOther: false, mbid: artist.id } : { isOther: true };
    } catch (error) {
        logger.warn("Album artist lookup failed", { albumMbid, error });
        return { isOther: false };
    }
}
