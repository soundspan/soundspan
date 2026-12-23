import type { Prisma } from "@prisma/client";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    LOCAL_TRACK_WHERE,
    TRACK_BROWSE_WHERE,
} from "../../utils/librarySorting";
import { normalizeArtistName } from "../../utils/artistNormalization";
import type { RadioSelectionClient } from "../libraryRadioGenreCandidates";
import type { PlayableArtist, SavedArtistRow } from "./tastePolicy";

function artistWithTrack(track: Prisma.TrackWhereInput) {
    return {
        albums: {
            some: {
                location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
                tracks: { some: { removedAt: null, ...track } },
            },
        },
    } satisfies Prisma.ArtistWhereInput;
}

/** Artists with at least one track in the visible library. */
export const PLAYABLE_ARTIST_WHERE = artistWithTrack(TRACK_BROWSE_WHERE);

/** Artists with at least one track stored on this server. */
export const LOCAL_ARTIST_WHERE = artistWithTrack(LOCAL_TRACK_WHERE);

const playableArtistSelect = {
    id: true,
    mbid: true,
    name: true,
    displayName: true,
    normalizedName: true,
} as const;

/** Load the playable artists with the given ids. */
export function loadPlayableArtists(
    client: RadioSelectionClient,
    ids: string[],
): Promise<PlayableArtist[]> {
    return client.artist.findMany({
        where: { AND: [PLAYABLE_ARTIST_WHERE, { id: { in: ids } }] },
        select: playableArtistSelect,
    });
}

/** Load every playable artist that one of the saved rows could refer to. */
export function loadArtistsForSavedRows(
    client: RadioSelectionClient,
    rows: readonly SavedArtistRow[],
): Promise<PlayableArtist[]> {
    if (rows.length === 0) return Promise.resolve([]);
    const removed = rows.filter((row) => row.artistId === null);
    const names = removed.map((row) => normalizeArtistName(row.artistName));
    return client.artist.findMany({
        where: {
            AND: [
                PLAYABLE_ARTIST_WHERE,
                {
                    OR: [
                        { id: { in: rows.flatMap((r) => r.artistId ?? []) } },
                        {
                            mbid: {
                                in: removed.flatMap((r) => r.artistMbid ?? []),
                            },
                        },
                        { normalizedName: { in: names.filter(Boolean) } },
                    ],
                },
            ],
        },
        select: playableArtistSelect,
    });
}
