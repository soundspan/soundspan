import { foldText } from "@soundspan/media-metadata-contract";
import { withinBudget } from "../utils/withTimeout";
import { musicBrainzService } from "./musicbrainz";
import {
    pickCertainAlbumMatch,
    type RemoteAlbumMbidCandidate,
    stripNarrowEdition,
    withPlainLabels,
} from "./remoteAlbumMbidMatch";
import {
    isCreditedTo,
    searchReleaseGroupCandidates,
} from "./remoteAlbumMbidResolution";
import { isWantedRecording } from "./recordingTitleMatch";
import { findLibraryHeldReleaseGroups } from "./remoteLibrary/matchedLibraryAlbums";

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
    /** The album artist, or the artist of the song when `track` is set. */
    artist: string;
    /** Release kind, when the catalog tells it. */
    kind?: "album" | "ep" | "single";
    /** A song by this artist that the album must have. */
    track?: string;
}

async function findReleaseGroup({
    title,
    artist,
    kind,
}: ExternalAlbumQuery): Promise<string | null> {
    // MusicBrainz files editions under one release group with the plain title.
    const short = stripNarrowEdition(withPlainLabels(title));
    const titles =
        foldText(short) === foldText(title) ? [title] : [title, short];
    const candidates: RemoteAlbumMbidCandidate[] = [];
    for (const wanted of titles) {
        candidates.push(
            ...(await searchReleaseGroupCandidates(
                wanted,
                { name: artist, mbid: null },
                { wholeCredit: true },
            )),
        );
        const match = pickCertainAlbumMatch(title, candidates, kind ?? null);
        if (match) return match;
    }
    return null;
}

async function hasSong(
    rgMbid: string,
    title: string,
    artist: string,
): Promise<boolean> {
    const found = await musicBrainzService.searchRecordingsInGroup(
        rgMbid,
        title,
    );
    return found.some(
        (entry) =>
            isCreditedTo(entry, artist) &&
            isWantedRecording(title, {
                title: String(entry.title ?? ""),
                disambiguation: String(entry.disambiguation ?? ""),
            }),
    );
}

/**
 * Catalogs name the artist of a song, not of its album. A compilation can share
 * its title with an album of that artist, so the album must have the song.
 */
async function findConfirmedGroup(
    album: ExternalAlbumQuery,
): Promise<string | null> {
    const rgMbid = await findReleaseGroup(album);
    if (!rgMbid || !album.track) return rgMbid;
    return (await hasSong(rgMbid, album.track, album.artist)) ? rgMbid : null;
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
        () => findConfirmedGroup(album),
        Date.now() + MATCH_BUDGET_MS,
    );
    if (!rgMbid) return null;
    const held = await findLibraryHeldReleaseGroups([rgMbid]);
    return { rgMbid, inLibrary: held.has(rgMbid) };
}
