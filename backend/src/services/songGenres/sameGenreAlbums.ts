/** Finds albums that share a genre with one album. */
import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { sampleTracks } from "../libraryRadioRandomSample";
import { genreTrackWhere, loadGenresOfTracks } from "./genreFilter";

const MAX_ALBUMS = 10;
/** Enough songs to find the albums, also when several share an album. */
const SAMPLED_SONGS = 200;

/**
 * Picks up to 10 albums with a visible song that shares a genre with a song of
 * the seed album. They come from the whole library. One seed album gives the
 * same albums until the matching songs change.
 */
export async function findAlbumsOfSameGenre(seedAlbumId: string) {
    const genres = await loadGenresOfTracks({
        ...TRACK_VISIBLE_WHERE,
        ...TRACK_BROWSE_WHERE,
        albumId: seedAlbumId,
    });
    const songs = await sampleTracks(prisma, {
        where: {
            AND: [
                TRACK_VISIBLE_WHERE,
                TRACK_BROWSE_WHERE,
                { albumId: { not: seedAlbumId } },
                await genreTrackWhere(genres),
            ],
        },
        select: { albumId: true },
        take: SAMPLED_SONGS,
        seedKey: `album-genres-${seedAlbumId}`,
    });
    const albumIds = [...new Set(songs.map(({ albumId }) => albumId))];
    return prisma.album.findMany({
        where: { id: { in: albumIds.slice(0, MAX_ALBUMS) } },
        include: { artist: true },
    });
}
