/**
 * Keeps the global chart behind Trending Now. All listeners share the stored
 * songs. Only the worker calls Last.fm and Deezer.
 */
import type { ChartSong } from "@prisma/client";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { findDeezerSong } from "../catalogSearch/deezerCatalog";
import type { CatalogSong } from "../catalogSearch/types";
import { lastFmService } from "../lastfm";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";
import { compareTitles } from "../matchTitles";
import { searchNamesOf } from "../recordingTitleMatch";
import { addDays } from "./releasePolicy";
import { parseChart, withGuestCredit, type ChartEntry } from "./trendingPolicy";

const log = logger.child("ChartSongs");
/** Songs read from the chart. */
const CHART_SIZE = 200;
/** Days after which a chart that could not be refreshed is no longer shown. */
const SHOWN_DAYS = 7;
/** Days after which the facts of a song are looked up again. */
const FACTS_DAYS = 30;
/** Failed lookups after which a run gives up. Deezer is probably down then. */
const MAX_FAILURES = 5;

/** The stored chart in order. Empty when it is missing or too old. */
export async function listChartSongs(now: Date): Promise<ChartSong[]> {
    return prisma.chartSong.findMany({
        where: { listedAt: { gte: addDays(now, -SHOWN_DAYS) } },
        orderBy: { rank: "asc" },
    });
}

/** Keep what earlier lookups found about a song that is still in the chart. */
function mergeFacts(
    entry: ChartEntry,
    known: ChartSong | undefined,
    now: Date,
): ChartSong {
    return {
        ...entry,
        durationSec: entry.durationSec ?? known?.durationSec ?? null,
        album: known?.album ?? null,
        isrc: known?.isrc ?? null,
        coverUrl: known?.coverUrl ?? null,
        factsCheckedAt: known?.factsCheckedAt ?? null,
        listedAt: now,
    };
}

/** Replace the stored chart. A failed request keeps it. */
export async function refreshChart(now: Date): Promise<number> {
    const entries = parseChart(await lastFmService.getChartTracks(CHART_SIZE));
    if (entries.length === 0) throw new Error("The chart has no usable song");
    await prisma.$transaction(async (tx) => {
        const stored = await tx.chartSong.findMany();
        const known = new Map(stored.map((song) => [song.songKey, song]));
        await tx.chartSong.deleteMany();
        await tx.chartSong.createMany({
            data: entries.map((entry) =>
                mergeFacts(entry, known.get(entry.songKey), now),
            ),
        });
    });
    return entries.length;
}

/** Pick the row that is the same version of the song by the same artist. */
function pickSong(
    song: ChartSong,
    rows: readonly CatalogSong[],
): CatalogSong | undefined {
    const artist = artistKey(song.artistName);
    return rows.find(
        (row) =>
            artistKey(row.artist) === artist &&
            compareTitles(song.title, withGuestCredit(row.title)).isSame,
    );
}

async function lookUpFacts(song: ChartSong, now: Date): Promise<void> {
    const [name] = searchNamesOf(song.title);
    const found = pickSong(song, await findDeezerSong(song.artistName, name));
    await prisma.chartSong.updateMany({
        where: { songKey: song.songKey },
        data: {
            factsCheckedAt: now,
            ...(found && {
                album: found.album,
                durationSec: found.durationSec ?? song.durationSec,
                isrc: found.isrc,
                coverUrl: found.image,
            }),
        },
    });
}

/**
 * Look up the album, length, ISRC and cover of songs that lack them, best
 * position first. Songs that are left at the deadline wait for the next run.
 */
export async function fillSongFacts(
    now: Date,
    deadlineMs: number,
): Promise<number> {
    const due = await prisma.chartSong.findMany({
        where: {
            OR: [
                { factsCheckedAt: null },
                { factsCheckedAt: { lt: addDays(now, -FACTS_DAYS) } },
            ],
        },
        orderBy: { rank: "asc" },
    });
    let filled = 0;
    let failed = 0;
    for (const song of due) {
        if (failed >= MAX_FAILURES || Date.now() >= deadlineMs) break;
        try {
            await lookUpFacts(song, now);
            filled += 1;
        } catch (error) {
            failed += 1;
            log.debug("Chart song lookup failed", { error });
        }
    }
    if (failed > 0) log.warn("Some chart song lookups failed", { failed });
    return filled;
}
