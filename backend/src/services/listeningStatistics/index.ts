/**
 * listeningStatistics — private play statistics for one listener.
 *
 * Every read is scoped to the listener, runs in one repeatable-read
 * transaction and is computed from live rows. Nothing is cached, so clearing
 * history changes the next response. Statistics count plays. They never
 * estimate listening time, because no play stores how long it was heard.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../../utils/librarySorting";
import { loadPlaybackAvailability } from "../playbackAvailability";
import type { PlaybackAvailability } from "../playbackBlock";
import { resolveCopyPlays } from "./copyPlays";
import { selectDiscoveries } from "./listeningInsights";
import { buildListeningTrend } from "./listeningTrend";
import { loadTracksByKey } from "./playableTracks";
import { loadPlayCalendarDays } from "./playCalendarBuckets";
import { earliestPlay, loadPlayTallies } from "./playTallies";
import { loadRecordingCatalog } from "./recordingCatalog";
import { groupRecordings } from "./recordingGroups";
import { rankRecordings } from "./recordingRanking";
import {
    resolveStatisticsPeriod,
    type StatisticsPeriod,
    type StatisticsRequest,
} from "./statisticsPeriod";
import {
    selectListed,
    toListeningStatistics,
    type Listening,
    type ListeningStatistics,
} from "./statisticsResponse";
import { createZoneCalendar } from "./zoneCalendar";

const STATEMENT_TIMEOUT_MS = 10_000;
const TRANSACTION_OPTIONS = {
    isolationLevel: "RepeatableRead",
    maxWait: 5_000,
    timeout: 30_000,
} as const;

async function loadListening(
    tx: Prisma.TransactionClient,
    userId: string,
    period: StatisticsPeriod,
    availability: PlaybackAvailability,
): Promise<Listening> {
    const wholeHistory = { start: null, end: null };
    const allTallies = await loadPlayTallies(tx, userId, wholeHistory);
    const periodTallies = period.start
        ? await loadPlayTallies(tx, userId, period)
        : allTallies;
    const catalog = await loadRecordingCatalog(tx, allTallies, availability);
    const { copies } = catalog;
    const groupOf = groupRecordings(copies.values(), catalog.mappedKeys);
    const { plays: allPlays } = resolveCopyPlays(catalog, allTallies);
    const { plays, unidentified } = resolveCopyPlays(catalog, periodTallies);
    const recordings = rankRecordings(copies, plays, groupOf);
    return {
        copies,
        allPlays,
        plays,
        unidentified,
        recordings,
        discoveries: selectDiscoveries(recordings, allPlays, groupOf, period),
        firstPlayedAt: earliestPlay(allTallies),
    };
}

async function loadStatistics(
    tx: Prisma.TransactionClient,
    userId: string,
    request: StatisticsRequest,
    now: Date,
    availability: PlaybackAvailability,
): Promise<ListeningStatistics> {
    await tx.$queryRaw`SELECT set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true)`;
    const { timezone } = request;
    const calendar = createZoneCalendar(timezone);
    const period = resolveStatisticsPeriod(request, calendar, now);
    const days = await loadPlayCalendarDays(tx, userId, period, timezone);
    const listening = await loadListening(tx, userId, period, availability);
    const listed = selectListed(listening);
    const tracks = await loadTracksByKey(
        tx,
        availability,
        [...listed.recordings, ...listed.discoveries].map(
            ({ copy }) => copy.key,
        ),
    );
    const libraryRecordings = await tx.track.count({
        where: { ...TRACK_VISIBLE_WHERE, ...TRACK_BROWSE_WHERE },
    });
    return toListeningStatistics({
        request,
        period,
        firstDay:
            listening.firstPlayedAt && calendar.dayOf(listening.firstPlayedAt),
        listening,
        tracks,
        trend: buildListeningTrend(period, days, calendar.dayOf(now)),
        totals: {
            plays: days.reduce((total, { plays }) => total + plays, 0),
            listeningDays: days.length,
        },
        libraryRecordings,
    });
}

/** Computes a listener's statistics for one period. */
export async function getListeningStatistics(
    userId: string,
    request: StatisticsRequest,
    now: Date,
): Promise<ListeningStatistics> {
    const availability = await loadPlaybackAvailability(userId);
    return prisma.$transaction(
        (tx) => loadStatistics(tx, userId, request, now, availability),
        TRANSACTION_OPTIONS,
    );
}
