import { UNNAMED_YOUTUBE_ARTISTS } from "../remoteProviders/youtubeSearchResponse";
import { ytMusicService } from "../youtubeMusic";
import { requireUsable } from "./parseRows";
import type { CatalogPage, CatalogPageRequest, CatalogSong } from "./types";

const YOUTUBE_PAGE_SIZE = 20;
const YOUTUBE_MAX_PAGE = 5;
const YOUTUBE_DEADLINE_MS = 20_000;

/**
 * Load one page of YouTube Music songs. YouTube Music has no offset, so a later
 * page asks for a longer list and keeps its end.
 */
export async function loadYouTubeSongs({
    query,
    page,
    userId,
}: CatalogPageRequest): Promise<CatalogPage<CatalogSong>> {
    if (page > YOUTUBE_MAX_PAGE) return { items: [], hasMore: false };
    const { results } = await ytMusicService.searchCanonical(
        userId,
        query,
        "songs",
        {
            limit: page * YOUTUBE_PAGE_SIZE,
            signal: AbortSignal.timeout(YOUTUBE_DEADLINE_MS),
        },
    );
    const rows = results.slice(
        (page - 1) * YOUTUBE_PAGE_SIZE,
        page * YOUTUBE_PAGE_SIZE,
    );
    const items = rows
        .filter((song) => !UNNAMED_YOUTUBE_ARTISTS.has(song.artistName))
        .map((song): CatalogSong => ({
            provider: "youtube",
            id: `youtube:${song.providerTrackId}`,
            title: song.title,
            artist: song.artistName,
            album: song.albumTitle,
            durationSec: song.durationSec,
            image: song.thumbnailUrl,
            isrc: null,
            mbid: null,
            listeners: null,
            youtubeVideoId: song.providerTrackId,
        }));
    return {
        items: requireUsable(rows, items),
        hasMore: rows.length === YOUTUBE_PAGE_SIZE && page < YOUTUBE_MAX_PAGE,
    };
}
