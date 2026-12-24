import { foldText } from "@soundspan/media-metadata-contract";
import type {
    CatalogAlbum,
    CatalogArtist,
    CatalogProvider,
    CatalogSong,
} from "@/lib/api/catalogSearch";
import { isNamesake, releaseKey } from "./albumIdentity";
import { toSongFacts } from "./songDedup";
import { SongIndex } from "./songIdentity";
import type { DiscoverResult } from "./types";

/** One catalog page and the time it reached the browser. */
export interface CatalogArrival<Row> {
    provider: CatalogProvider;
    receivedAt: number;
    /** Result page, starting at 1. */
    page: number;
    items: Row[];
}

/** First pages that arrive this close together are ranked as one group. */
export const ARRIVAL_WINDOW_MS = 300;
// Reciprocal rank fusion. The constant keeps one provider's first place from
// outweighing a song that several providers found.
const RANK_OFFSET = 60;
const PROVIDER_ORDER: readonly CatalogProvider[] = [
    "deezer",
    "tidal",
    "youtube",
    "lastfm",
];

/** Pages that are ranked together and shown at the same time. */
export interface ArrivalGroup<Row> {
    startedAt: number;
    arrivals: CatalogArrival<Row>[];
}

/**
 * Split arrivals into groups in the order they arrived. A group is ranked once.
 * Each later page is a group of its own, so it cannot move rows on screen. An
 * empty page shows no rows, so it starts no group.
 */
export function groupArrivals<Row>(
    arrivals: readonly CatalogArrival<Row>[],
): ArrivalGroup<Row>[] {
    const ordered = arrivals
        .filter(({ items }) => items.length > 0)
        .sort((a, b) => a.receivedAt - b.receivedAt);
    const groups: ArrivalGroup<Row>[] = [];
    for (const arrival of ordered) {
        const { page, receivedAt } = arrival;
        // A later page can arrive between two first pages.
        const current = groups.findLast(
            ({ arrivals: [first] }) => first?.page === 1,
        );
        if (
            page === 1 &&
            current &&
            receivedAt - current.startedAt <= ARRIVAL_WINDOW_MS
        )
            current.arrivals.push(arrival);
        else groups.push({ startedAt: receivedAt, arrivals: [arrival] });
    }
    for (const group of groups)
        group.arrivals.sort(
            (a, b) =>
                PROVIDER_ORDER.indexOf(a.provider) -
                PROVIDER_ORDER.indexOf(b.provider),
        );
    return groups;
}

interface MergeRules<Row, Result> {
    toResult(row: Row): Result;
    isExact(result: Result): boolean;
    /** Fill the facts that a row still lacks. Facts that it has never change. */
    enrich(target: Result, extra: Result): void;
    /** Runs once for each row, before it is shown. */
    onRanked?(row: Result): void;
    createIndex(): {
        find(result: Result): Result | undefined;
        add(result: Result): void;
        /** Take in the facts that a listed row gained. */
        learn?(result: Result): void;
    };
}

function enrichDiscovery(target: DiscoverResult, extra: DiscoverResult): void {
    target.mbid ||= extra.mbid;
    target.image ||= extra.image;
    target.album ||= extra.album;
    target.isrc ||= extra.isrc;
    target.durationSec ||= extra.durationSec;
    target.listeners ||= extra.listeners;
    target.tidalTrackId ||= extra.tidalTrackId;
    target.youtubeVideoId ||= extra.youtubeVideoId;
    if (extra.copies) target.copies = { ...extra.copies, ...target.copies };
}

/** Keep the facts of a streaming copy, because joined rows lose them. */
function copiesOf(song: CatalogSong): DiscoverResult["copies"] {
    const { title, artist, album, durationSec, image } = song;
    const copy = { title, artist, album, durationSec, image };
    if (song.tidalTrackId) return { tidal: copy };
    return song.youtubeVideoId ? { youtube: copy } : undefined;
}

/**
 * Merge catalog pages into one list. Within a group, exact matches come first
 * and then rows that ranked high or that several providers found. A later group
 * only adds facts to shown rows and appends rows below them.
 */
function mergeArrivals<Row, Result>(
    arrivals: readonly CatalogArrival<Row>[],
    rules: MergeRules<Row, Result>,
): Result[] {
    const index = rules.createIndex();
    const merged: Result[] = [];
    for (const group of groupArrivals(arrivals)) {
        const scores = new Map<Result, number>();
        const exact = new Set<Result>();
        for (const { items } of group.arrivals) {
            const listed = new Set<Result>();
            items.forEach((item, rank) => {
                const found = rules.toResult(item);
                const known = index.find(found);
                if (known) {
                    rules.enrich(known, found);
                    index.learn?.(known);
                } else index.add(found);
                const row = known ?? found;
                // A shown row keeps its place. A provider can list a song twice.
                if (known && !scores.has(known)) return;
                // Copies are labelled differently, so one exact copy is enough.
                if (rules.isExact(found)) exact.add(row);
                if (listed.has(row)) return;
                listed.add(row);
                const score = scores.get(row) ?? 0;
                scores.set(row, score + 1 / (RANK_OFFSET + rank));
            });
        }
        const ranked = rankGroup(scores, exact);
        ranked.forEach((row) => rules.onRanked?.(row));
        merged.push(...ranked);
    }
    return merged;
}

function rankGroup<Result>(
    scores: Map<Result, number>,
    exact: ReadonlySet<Result>,
): Result[] {
    return [...scores]
        .map(([row, score]) => ({ row, score, exact: exact.has(row) ? 1 : 0 }))
        .sort((a, b) => b.exact - a.exact || b.score - a.score)
        .map(({ row }) => row);
}

function createSongIndex() {
    const songs = new SongIndex(toSongFacts);
    return {
        find: (result: DiscoverResult) => songs.find(toSongFacts(result)),
        add: (result: DiscoverResult) => songs.add(result),
        learn: (result: DiscoverResult) => songs.learn(result),
    };
}

/** Find rows by one text key. Rows with one key can still differ. */
function createKeyIndex<Result>(
    keyOf: (result: Result) => string,
    isSame: (row: Result, result: Result) => boolean = () => true,
) {
    const rows = new Map<string, Result[]>();
    return {
        find: (result: Result) =>
            rows.get(keyOf(result))?.find((row) => isSame(row, result)),
        add: (result: Result) => {
            const key = keyOf(result);
            rows.set(key, [...(rows.get(key) ?? []), result]);
        },
    };
}

/** Merge song pages from every catalog for one search. */
export function mergeCatalogSongs(
    arrivals: readonly CatalogArrival<CatalogSong>[],
    query: string,
): DiscoverResult[] {
    const wanted = foldText(query);
    return mergeArrivals(arrivals, {
        toResult: (found) => {
            const { provider: _provider, title, ...song } = found;
            return {
                type: "track",
                ...song,
                name: title,
                image: song.image ?? undefined,
                mbid: song.mbid ?? undefined,
                listeners: song.listeners ?? undefined,
                copies: copiesOf(found),
            };
        },
        isExact: ({ name, artist = "" }) =>
            [name, artist, artist + name, name + artist].some(
                (text) => foldText(text) === wanted,
            ),
        enrich: enrichDiscovery,
        onRanked: (row) => {
            row.firstFacts = toSongFacts(row);
        },
        createIndex: createSongIndex,
    });
}

/** Merge artist results from every catalog for one search. */
export function mergeCatalogArtists(
    arrivals: readonly CatalogArrival<CatalogArtist>[],
    query: string,
): DiscoverResult[] {
    const wanted = foldText(query);
    return mergeArrivals(arrivals, {
        toResult: ({ provider: _provider, ...artist }) => ({
            type: "music",
            ...artist,
            image: artist.image ?? undefined,
            mbid: artist.mbid ?? undefined,
            listeners: artist.listeners ?? undefined,
        }),
        isExact: ({ name }) => foldText(name) === wanted,
        enrich: enrichDiscovery,
        createIndex: () => createKeyIndex(({ name }) => foldText(name)),
    });
}

/** An album from outside the library. */
export type ExternalAlbum = Omit<CatalogAlbum, "provider">;

/** Merge album pages from every catalog for one search. */
export function mergeCatalogAlbums(
    arrivals: readonly CatalogArrival<CatalogAlbum>[],
    query: string,
): ExternalAlbum[] {
    const wanted = foldText(query);
    return mergeArrivals<CatalogAlbum, ExternalAlbum>(arrivals, {
        toResult: ({ provider: _provider, ...album }) => album,
        isExact: ({ title, artist }) =>
            [title, artist, artist + title, title + artist].some(
                (text) => foldText(text) === wanted,
            ),
        enrich: (album, extra) => {
            album.image ??= extra.image;
            album.kind ??= extra.kind;
            // Another edition has its own year and its own songs.
            if (foldText(album.title) !== foldText(extra.title)) return;
            album.year ??= extra.year;
            album.trackCount ??= extra.trackCount;
        },
        createIndex: () =>
            createKeyIndex<ExternalAlbum>(
                releaseKey,
                (row, album) => !isNamesake(row, album),
            ),
    });
}
