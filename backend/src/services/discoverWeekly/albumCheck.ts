import { z } from "zod";
import { normalizeForExactKey } from "../../utils/artistNormalization";
import { logger } from "../../utils/logger";
import { musicBrainzService } from "../musicbrainz";

const releaseGroup = z.object({
    "primary-type": z.string().nullish(),
    "secondary-types": z.array(z.string()).nullish(),
    "artist-credit": z
        .array(
            z.object({
                name: z.string().nullish(),
                artist: z.object({ id: z.string().min(1), name: z.string() }),
            }),
        )
        .min(1),
});

/** Kinds of release that are no studio album. */
const OTHER_KINDS: ReadonlySet<string> = new Set([
    "Single",
    "Broadcast",
    "Live",
    "Compilation",
    "Remix",
    "DJ-mix",
    "Demo",
    "Interview",
    "Spokenword",
    "Audiobook",
]);

/** What MusicBrainz says about a candidate for Discover Weekly. */
export interface AlbumCheck {
    /** False for an album of somebody else, a single, a live album and so on. */
    isUsable: boolean;
    /** MusicBrainz id of the artist. Unknown when the lookup failed. */
    artistMbid?: string;
}

/**
 * Check an album before it is downloaded. The album search can find an album
 * of another artist, and song lists name singles too. The artist id belongs to
 * the album, because the Lidarr cleanup needs it to keep the artist.
 */
export async function checkAlbum(
    albumMbid: string,
    artistName: string,
): Promise<AlbumCheck> {
    try {
        const reply = releaseGroup.safeParse(
            await musicBrainzService.getReleaseGroup(albumMbid),
        );
        if (!reply.success) return { isUsable: true };
        const { data } = reply;
        const [{ name, artist }] = data["artist-credit"];
        const wanted = normalizeForExactKey(artistName);
        const isSameArtist = [name ?? "", artist.name].some(
            (known) => normalizeForExactKey(known) === wanted,
        );
        const kinds = [
            data["primary-type"] ?? "",
            ...(data["secondary-types"] ?? []),
        ];
        const isUsable =
            isSameArtist && !kinds.some((kind) => OTHER_KINDS.has(kind));
        return isUsable ? { isUsable, artistMbid: artist.id } : { isUsable };
    } catch (error) {
        logger.warn("Album lookup failed", { albumMbid, error });
        return { isUsable: true };
    }
}
