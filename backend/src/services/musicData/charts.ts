/** The songs and artists that many people play now. */
import { z } from "zod";
import { optionalCount, parseRows } from "../catalogSearch/parseRows";
import { deezerService } from "../deezer";
import { lastFmService } from "../lastfm";
import { parseDeezerArtists } from "./deezerArtists";
import { askSources, cached } from "./sources";

const ARTIST_CHART_SECONDS = 6 * 60 * 60;

/** A chart song in the form that Last.fm sends. */
interface ChartRow {
    name: string;
    artist: { name: string; mbid?: string };
    duration: number | null;
}

const deezerSong = z
    .object({
        title: z.string().trim().min(1),
        artist: z.object({ name: z.string().trim().min(1) }),
        duration: optionalCount,
    })
    .transform(({ title, artist, duration }): ChartRow => ({
        name: title,
        artist: { name: artist.name },
        duration,
    }));

async function loadDeezerSongs(limit: number): Promise<ChartRow[]> {
    const rows = await deezerService.readList(["chart", "0", "tracks"], {
        limit,
    });
    return parseRows(rows, deezerSong);
}

/** Read the raw songs of the chart in order. Throws when no chart answers. */
export async function loadSongChart(limit: number): Promise<unknown[]> {
    return askSources<unknown>([
        { name: "lastfm", load: () => lastFmService.getChartTracks(limit) },
        { name: "deezer", load: () => loadDeezerSongs(limit) },
    ]);
}

/** A popular artist as the web app shows it. */
export interface PopularArtist {
    type: "music";
    id: string;
    name: string;
    /** 0 when the chart does not count listeners. */
    listeners: number;
    playCount: number;
    url: string;
    image: string | null;
    mbid?: string;
}

async function loadDeezerChartArtists(limit: number): Promise<PopularArtist[]> {
    return cached(`deezer:chart-artists:${limit}`, ARTIST_CHART_SECONDS, () =>
        deezerService
            .readList(["chart", "0", "artists"], { limit })
            .then(parseDeezerArtists)
            .then((artists) =>
                artists.map(({ id, name, image }) => ({
                    type: "music" as const,
                    id: name,
                    name,
                    listeners: 0,
                    playCount: 0,
                    url: `https://www.deezer.com/artist/${id}`,
                    image,
                })),
            ),
    );
}

/** Popular artists in chart order. Throws when no chart answers. */
export async function loadPopularArtists(
    limit: number,
): Promise<PopularArtist[]> {
    return askSources<PopularArtist>([
        { name: "lastfm", load: () => lastFmService.getTopChartArtists(limit) },
        { name: "deezer", load: () => loadDeezerChartArtists(limit) },
    ]);
}
