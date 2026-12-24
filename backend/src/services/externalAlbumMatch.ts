import { prisma } from "../utils/db";
import { withinBudget } from "../utils/withTimeout";
import {
    pickCertainAlbumMatch,
    type RemoteAlbumMbidCandidate,
    stripNarrowEdition,
} from "./remoteAlbumMbidMatch";
import { searchReleaseGroupCandidates } from "./remoteAlbumMbidResolution";

// MusicBrainz allows one request per second, so a lookup can wait in line.
const MATCH_BUDGET_MS = 15_000;

/** The MusicBrainz release group of an album from another catalog. */
export interface ExternalAlbumMatch {
    rgMbid: string;
    inLibrary: boolean;
}

/** An album as another catalog describes it. */
export interface ExternalAlbumQuery {
    title: string;
    artist: string;
    /** Release kind, when the catalog tells it. */
    kind?: "album" | "ep" | "single";
}

async function findReleaseGroup({
    title,
    artist,
    kind,
}: ExternalAlbumQuery): Promise<string | null> {
    // MusicBrainz files editions under one release group with the plain title.
    const titles = new Set([title, stripNarrowEdition(title)]);
    const candidates: RemoteAlbumMbidCandidate[] = [];
    for (const wanted of titles) {
        candidates.push(
            ...(await searchReleaseGroupCandidates(
                wanted,
                { name: artist, mbid: null },
                { acceptFullCredit: true },
            )),
        );
        const match = pickCertainAlbumMatch(title, candidates, kind ?? null);
        if (match) return match;
    }
    return null;
}

/**
 * Match an album by artist and title. Null when MusicBrainz has no certain
 * match, because a download or request of the wrong album cannot be taken back
 * by the listener. Request failures and a missed deadline propagate.
 */
export async function matchExternalAlbum(
    album: ExternalAlbumQuery,
): Promise<ExternalAlbumMatch | null> {
    const rgMbid = await withinBudget(
        () => findReleaseGroup(album),
        Date.now() + MATCH_BUDGET_MS,
    );
    if (!rgMbid) return null;
    const owned = await prisma.album.findFirst({
        where: { rgMbid, location: "LIBRARY" },
        select: { id: true },
    });
    return { rgMbid, inLibrary: owned !== null };
}
