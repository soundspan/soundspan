/**
 * Genres of artists and albums for servers without Last.fm data. ListenBrainz
 * sends the genres that MusicBrainz users voted for. Deezer knows one broad
 * genre per album.
 */
import { z } from "zod";
import {
    normalizeForExactKey,
    normalizeForFuzzyMatch,
} from "../../utils/artistNormalization";
import { isRealArtistMbid } from "../../utils/musicIds";
import { parseRows } from "../catalogSearch/parseRows";
import { deezerService } from "../deezer";
import { loadListenBrainzGenres } from "../listenBrainzMetadata";
import { findDeezerArtist } from "./deezerArtists";
import { deezerGenreNames } from "./deezerGenres";
import { answerOrNothing, askSources } from "./sources";

const ALBUM_ROWS = 100;
const SEARCH_ROWS = 10;

const albumRow = z.object({
    title: z.string().trim().min(1),
    genre_id: z.number().int().positive().nullable().catch(null),
    artist: z.object({ name: z.string() }).nullish().catch(null),
});

/** Names of the most common genres first. */
async function namesByCount(genreIds: readonly number[]): Promise<string[]> {
    const counts = new Map<number, number>();
    for (const id of genreIds) counts.set(id, (counts.get(id) ?? 0) + 1);
    const sorted = [...counts].sort((left, right) => right[1] - left[1]);
    return deezerGenreNames(sorted.map(([id]) => id));
}

async function loadDeezerArtistGenres(name: string): Promise<string[]> {
    const artist = await findDeezerArtist(name);
    if (!artist) return [];
    const rows = await deezerService.readList(["artist", artist.id, "albums"], {
        limit: ALBUM_ROWS,
    });
    return namesByCount(
        parseRows(rows, albumRow).flatMap(({ genre_id }) => genre_id ?? []),
    );
}

async function loadDeezerAlbumGenres(
    artistName: string,
    title: string,
): Promise<string[]> {
    const rows = await deezerService.searchCatalog(
        "album",
        `${artistName} ${title}`,
        { limit: SEARCH_ROWS, index: 0 },
    );
    const artistKey = normalizeForExactKey(artistName);
    const titleKey = normalizeForFuzzyMatch(title);
    const album = parseRows(rows, albumRow).find(
        (row) =>
            row.genre_id !== null &&
            normalizeForExactKey(row.artist?.name ?? "") === artistKey &&
            normalizeForFuzzyMatch(row.title) === titleKey,
    );
    return album?.genre_id ? namesByCount([album.genre_id]) : [];
}

/** Genres of an artist, most fitting first. Empty when the lookup fails. */
export async function findArtistGenres(
    name: string,
    mbid: string | null,
): Promise<string[]> {
    return answerOrNothing(
        askSources<string>([
            {
                name: "listenbrainz",
                load: async () =>
                    mbid && isRealArtistMbid(mbid)
                        ? loadListenBrainzGenres("artist", mbid)
                        : [],
            },
            { name: "deezer", load: () => loadDeezerArtistGenres(name) },
        ]),
    );
}

/** Genres of an album, most fitting first. Empty when the lookup fails. */
export async function findAlbumGenres(
    artistName: string,
    title: string,
    rgMbid: string | null,
): Promise<string[]> {
    return answerOrNothing(
        askSources<string>([
            {
                name: "listenbrainz",
                load: async () =>
                    rgMbid
                        ? loadListenBrainzGenres("release_group", rgMbid)
                        : [],
            },
            {
                name: "deezer",
                load: () => loadDeezerAlbumGenres(artistName, title),
            },
        ]),
    );
}
