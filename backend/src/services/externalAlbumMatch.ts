import { prisma } from "../utils/db";
import { withinBudget } from "../utils/withTimeout";
import { stripNarrowEdition } from "./remoteAlbumMbidMatch";
import { searchMusicBrainzMatch } from "./remoteAlbumMbidResolution";

// MusicBrainz allows one request per second, so a lookup can wait in line.
const MATCH_BUDGET_MS = 15_000;

/** The MusicBrainz release group of an album from another catalog. */
export interface ExternalAlbumMatch {
    rgMbid: string;
    inLibrary: boolean;
}

async function findReleaseGroup(
    title: string,
    artist: string,
): Promise<string | null> {
    // MusicBrainz files editions under one release group with the plain title.
    const titles = [...new Set([title, stripNarrowEdition(title)])];
    for (const candidate of titles) {
        const match = await searchMusicBrainzMatch(
            candidate,
            { name: artist, mbid: null },
            true,
        );
        if (match) return match.rgMbid;
    }
    return null;
}

/**
 * Match an album by artist and title. Null when MusicBrainz has no certain
 * match, because a download or request of the wrong album cannot be taken back
 * by the listener. Request failures and a missed deadline propagate.
 */
export async function matchExternalAlbum(album: {
    title: string;
    artist: string;
}): Promise<ExternalAlbumMatch | null> {
    const rgMbid = await withinBudget(
        () => findReleaseGroup(album.title, album.artist),
        Date.now() + MATCH_BUDGET_MS,
    );
    if (!rgMbid) return null;
    const owned = await prisma.album.findFirst({
        where: { rgMbid, location: "LIBRARY" },
        select: { id: true },
    });
    return { rgMbid, inLibrary: owned !== null };
}
