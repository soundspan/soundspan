/**
 * Pure rules for Trending Now: which chart rows count, how well a song fits a
 * listener, and the order of one day.
 */
import { songTitleKey } from "@soundspan/media-metadata-contract";
import type { ChartSong } from "@prisma/client";
import { z } from "zod";
import { isRealArtistMbid } from "../../utils/musicIds";
import {
    optionalCount,
    optionalText,
    parseRows,
} from "../catalogSearch/parseRows";
import { artistKey, type TasteSeed } from "../listenerTaste/tasteProfilePolicy";
import {
    hasAvoidedArtist,
    toDateText,
    type AvoidedArtists,
} from "./releasePolicy";
import { seededShare } from "./seededShare";
import { scoreCandidates, type SeedNeighbors } from "./suggestionPolicy";

/** Artist weight is damped, so one favorite does not always lead. */
const ARTIST_WEIGHT_EXPONENT = 0.5;
/** A similar artist counts less than one that the listener plays. */
const SIMILAR_SHARE = 0.5;
/** Most songs of one artist. A chart can hold a whole new album. */
const MAX_PER_ARTIST = 2;

/** A longer gap means another cut, such as an extended mix without a label. */
export const MAX_LENGTH_GAP_SECONDS = 30;

/** What the chart itself says about a song. */
export type ChartEntry = Pick<
    ChartSong,
    "songKey" | "rank" | "title" | "artistName" | "artistMbid" | "durationSec"
>;

const chartRow = z.object({
    name: z.string().trim().min(1),
    artist: z.object({ name: z.string().trim().min(1), mbid: optionalText }),
    // The chart sends 0 for an unknown length.
    duration: optionalCount,
});

/**
 * Write "(with A)" as "(feat. A)". Title matching knows only the second form as
 * a guest and would take the first one for another version of the song.
 */
export function withGuestCredit(title: string): string {
    return title.replace(/([([])with (?=[^()[\]]+[)\]])/i, "$1feat. ");
}

/** Identity of a song in the chart, or null for a placeholder artist. */
function toSongKey(artistName: string, title: string): string | null {
    const artist = artistKey(artistName);
    return artist && `${artist}|${songTitleKey(title)}`;
}

/** Read the raw chart. Repeated songs keep their best position. */
export function parseChart(rows: unknown[]): ChartEntry[] {
    const entries = new Map<string, ChartEntry>();
    for (const { name, artist, duration } of parseRows(rows, chartRow)) {
        const title = withGuestCredit(name);
        const songKey = toSongKey(artist.name, title);
        if (!songKey || entries.has(songKey)) continue;
        const { mbid } = artist;
        entries.set(songKey, {
            songKey,
            rank: entries.size + 1,
            title,
            artistName: artist.name,
            artistMbid:
                mbid && isRealArtistMbid(mbid) ? mbid.toLowerCase() : null,
            durationSec: duration && Math.round(duration),
        });
    }
    return [...entries.values()];
}

/** How much a listener cares about each artist, by artist key. */
export function scoreArtists(
    seeds: readonly TasteSeed[],
    neighbors: readonly SeedNeighbors[],
): Map<string, number> {
    const scores = new Map(
        scoreCandidates(neighbors).map(({ key, score }) => [
            key,
            score * SIMILAR_SHARE,
        ]),
    );
    for (const { key, weight } of seeds) {
        const own = Math.pow(weight, ARTIST_WEIGHT_EXPONENT);
        scores.set(key, own + (scores.get(key) ?? 0));
    }
    return scores;
}

/** Inputs of {@link orderChart}. */
export interface ChartOrder<Song extends ChartEntry> {
    /** Songs in chart order. */
    songs: readonly Song[];
    /** Result of {@link scoreArtists}. */
    scores: ReadonlyMap<string, number>;
    excluded: AvoidedArtists;
    userId: string;
    day: Date;
}

const keyOf = ({ artistName }: ChartEntry): string =>
    artistKey(artistName) ?? "";

function capPerArtist<Song extends ChartEntry>(songs: readonly Song[]): Song[] {
    const counts = new Map<string, number>();
    return songs.filter((song) => {
        const count = counts.get(keyOf(song)) ?? 0;
        counts.set(keyOf(song), count + 1);
        return count < MAX_PER_ARTIST;
    });
}

/**
 * Order the chart for one listener and day. Songs of artists that the listener
 * plays, or of similar ones, come first in an order that changes every day and
 * favors the best matches. All other songs follow in chart order.
 */
export function orderChart<Song extends ChartEntry>({
    songs,
    scores,
    excluded,
    userId,
    day,
}: ChartOrder<Song>): Song[] {
    const allowed = songs.filter(
        ({ artistName, artistMbid }) =>
            !hasAvoidedArtist(
                { artistName, artistMbids: artistMbid ? [artistMbid] : [] },
                excluded,
            ),
    );
    // Weighted sampling without replacement (Efraimidis-Spirakis).
    const drawn = allowed
        .flatMap((song) => {
            const score = scores.get(keyOf(song)) ?? 0;
            if (score <= 0) return [];
            const seed = `trending-${userId}-${toDateText(day)}-${song.songKey}`;
            return [{ song, order: Math.log(seededShare(seed)) / score }];
        })
        .sort((left, right) => right.order - left.order)
        .map(({ song }) => song);
    const isDrawn = new Set(drawn);
    return capPerArtist([
        ...drawn,
        ...allowed.filter((song) => !isDrawn.has(song)),
    ]);
}
