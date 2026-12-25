/**
 * Serves "Trending Now": the global chart in the order that fits one listener.
 * It reads stored rows only, so a page load never contacts a provider.
 */
import type { ChartSong } from "@prisma/client";
import { prisma } from "../../utils/db";
import { loadTasteProfile } from "../listenerTaste/tasteProfile";
import {
    artistKey,
    type TasteProfile,
} from "../listenerTaste/tasteProfilePolicy";
import { listChartSongs } from "./chartSongs";
import {
    findDislikedSongs,
    findLibraryCopies,
    type PlayableTrack,
} from "./libraryCopies";
import type { AvoidedArtists } from "./releasePolicy";
import { loadNeighbors } from "./seedNeighbors";
import { suggestionDay } from "./suggestionPolicy";
import { orderChart, scoreArtists } from "./trendingPolicy";

/** Most songs that one row can show. */
export const MAX_TRENDING_SONGS = 20;

/** One song of the chart as the API returns it. */
export interface TrendingSong {
    id: string;
    title: string;
    artist: string;
    album: string | null;
    durationSec: number | null;
    isrc: string | null;
    coverUrl: string | null;
    /** The copy in the library or on a linked server, ready to play. */
    libraryTrack: PlayableTrack | null;
}

/** Disliked artists, and those hidden with "Not interested". */
async function loadExcluded(
    userId: string,
    songs: readonly ChartSong[],
    { avoidedKeys, avoidedMbids }: TasteProfile,
): Promise<AvoidedArtists> {
    const keys = songs.flatMap((song) => artistKey(song.artistName) ?? []);
    const mbids = songs.flatMap(({ artistMbid }) => artistMbid ?? []);
    const hidden = await prisma.listenerSuggestion.findMany({
        where: {
            userId,
            hiddenAt: { not: null },
            OR: [
                { artistKey: { in: keys } },
                { artistMbid: { in: mbids, mode: "insensitive" } },
            ],
        },
        select: { artistKey: true, artistMbid: true },
    });
    return {
        avoidedKeys: new Set([
            ...avoidedKeys,
            ...hidden.map((row) => row.artistKey),
        ]),
        avoidedMbids: new Set([
            ...avoidedMbids,
            ...hidden.flatMap((row) => row.artistMbid?.toLowerCase() ?? []),
        ]),
    };
}

/** Today's chart for the listener, without disliked songs and artists. */
export async function listTrendingSongs(
    userId: string,
    limit: number,
    now: Date = new Date(),
): Promise<TrendingSong[]> {
    const chart = await listChartSongs(now);
    if (chart.length === 0) return [];
    const profile = await loadTasteProfile(userId, now);
    const [neighbors, excluded, disliked] = await Promise.all([
        loadNeighbors(profile.seeds),
        loadExcluded(userId, chart, profile),
        findDislikedSongs(userId, chart),
    ]);
    const picked = orderChart({
        // An artist's other songs take the places of the disliked ones.
        songs: chart.filter(({ songKey }) => !disliked.has(songKey)),
        scores: scoreArtists(profile.seeds, neighbors),
        excluded,
        userId,
        day: suggestionDay(now),
    }).slice(0, limit);
    const copies = await findLibraryCopies(picked);
    return picked.map((song) => ({
        id: song.songKey,
        title: song.title,
        artist: song.artistName,
        album: song.album,
        durationSec: song.durationSec,
        isrc: song.isrc,
        coverUrl: song.coverUrl,
        libraryTrack: copies.get(song.songKey) ?? null,
    }));
}
