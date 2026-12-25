/**
 * Release Radar: releases of the artists that a listener follows, joined with
 * the calendar of Lidarr when Lidarr is set up.
 */
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { withinBudget } from "../../utils/withTimeout";
import { lidarrService, type CalendarRelease } from "../lidarr";
import { loadTasteProfile } from "../listenerTaste/tasteProfile";
import {
    mapCalendarReleaseToRadarItem,
    sortByReleaseDateAsc,
    sortByReleaseDateDesc,
    type ReleaseRadarItem,
} from "../releaseContracts";
import {
    findHiddenReleases,
    loadFollowedReleases,
    toRadarItems,
} from "./newReleases";
import { findOwnedReleases } from "./ownedReleases";
import { requestReleaseLookup } from "./releaseLookupJobs";
import { addDays, type ReleaseWindow } from "./releasePolicy";
import { suggestionDay } from "./suggestionPolicy";

const log = logger.child("ReleaseRadar");
/** The page shows stored releases without Lidarr when Lidarr is slower. */
const LIDARR_BUDGET_MS = 8_000;
const MAX_SIMILAR_ARTISTS = 50;

/** Response of `GET /api/releases/radar`. */
export interface ReleaseRadar {
    upcoming: ReleaseRadarItem[];
    recent: ReleaseRadarItem[];
    /** True while the first lookup for this listener has not finished. */
    isPending: boolean;
    monitoredArtistCount: number;
    similarArtistCount: number;
}

interface LidarrData {
    releases: CalendarRelease[];
    monitoredMbids: Set<string>;
}

/** Ask Lidarr one thing. The answer is empty when Lidarr fails or is slow. */
async function askLidarr<T>(question: () => Promise<T[]>): Promise<T[]> {
    try {
        return await withinBudget(question, Date.now() + LIDARR_BUDGET_MS);
    } catch (error) {
        log.warn("Release Radar goes on without an answer from Lidarr", {
            error,
        });
        return [];
    }
}

async function loadLidarr({ from, to }: ReleaseWindow): Promise<LidarrData> {
    const [releases, artists] = await Promise.all([
        askLidarr(() => lidarrService.getCalendar(from, to)),
        askLidarr(() => lidarrService.getMonitoredArtists()),
    ]);
    return {
        releases,
        monitoredMbids: new Set(artists.map(({ mbid }) => mbid)),
    };
}

/** Similar artists of the library that Lidarr does not monitor. */
async function countSimilarArtists(
    monitoredMbids: ReadonlySet<string>,
): Promise<number> {
    const similar = await prisma.similarArtist.findMany({
        where: {
            fromArtist: { albums: { some: {} } },
            toArtist: { albums: { none: {} } },
        },
        select: { toArtist: { select: { mbid: true } } },
        orderBy: { weight: "desc" },
        take: MAX_SIMILAR_ARTISTS,
    });
    return similar.filter(
        ({ toArtist: { mbid } }) => mbid && !monitoredMbids.has(mbid),
    ).length;
}

/** Calendar releases with a disliked artist, also a featured one. */
async function findDisliked(
    releases: readonly CalendarRelease[],
    avoidedMbids: ReadonlySet<string>,
): Promise<Set<string>> {
    if (avoidedMbids.size === 0) return new Set();
    // Lidarr names one artist only. The stored release knows all of them.
    const stored = await prisma.recentRelease.findMany({
        where: {
            rgMbid: { in: releases.map(({ albumMbid }) => albumMbid) },
            artistMbids: { hasSome: [...avoidedMbids] },
        },
        select: { rgMbid: true },
    });
    const byMainArtist = releases.filter(({ artistMbid }) =>
        avoidedMbids.has(artistMbid ?? ""),
    );
    return new Set([
        ...stored.map(({ rgMbid }) => rgMbid),
        ...byMainArtist.map(({ albumMbid }) => albumMbid),
    ]);
}

async function toCalendarItems(
    userId: string,
    releases: readonly CalendarRelease[],
    avoidedMbids: ReadonlySet<string>,
    now: Date,
): Promise<ReleaseRadarItem[]> {
    const known = releases
        .filter(({ albumMbid }) => albumMbid)
        .map((release) => ({
            ...release,
            albumMbid: release.albumMbid.toLowerCase(),
        }));
    const rgMbids = known.map(({ albumMbid }) => albumMbid);
    const [owned, hidden, disliked] = await Promise.all([
        findOwnedReleases(
            known.map(({ albumMbid, title, artistName }) => ({
                rgMbid: albumMbid,
                title,
                artistName,
                primaryType: null,
            })),
        ),
        findHiddenReleases(userId, rgMbids),
        findDisliked(known, avoidedMbids),
    ]);
    return known
        .filter(
            ({ albumMbid }) =>
                !hidden.has(albumMbid) && !disliked.has(albumMbid),
        )
        .map((release) => mapCalendarReleaseToRadarItem(release, now, owned));
}

async function loadFollowed(userId: string, window: ReleaseWindow, now: Date) {
    const profile = await loadTasteProfile(userId, now);
    const { avoidedMbids } = profile;
    if (!config.features.discovery) {
        return { items: [], isPending: false, avoidedMbids };
    }
    const { releases, needsLookup, isPending } = await loadFollowedReleases(
        userId,
        profile,
        window,
        now,
    );
    if (needsLookup) await requestReleaseLookup(userId);
    const items = await toRadarItems(releases, suggestionDay(now));
    return { items, isPending, avoidedMbids };
}

/**
 * Join both sources. Lidarr knows what it already has, and the other source
 * knows the type and all credited artists.
 */
export function mergeRadarItems(
    calendar: readonly ReleaseRadarItem[],
    followed: readonly ReleaseRadarItem[],
): ReleaseRadarItem[] {
    const byMbid = new Map(followed.map((item) => [item.albumMbid, item]));
    const joined = calendar.map((item) => {
        const match = byMbid.get(item.albumMbid);
        if (!match) return item;
        byMbid.delete(item.albumMbid);
        const { type, artistCredit, coverUrl, coverPending } = match;
        return item.coverUrl
            ? { ...item, type, artistCredit }
            : { ...item, type, artistCredit, coverUrl, coverPending };
    });
    return [...joined, ...byMbid.values()];
}

/** Load the radar of one listener for a number of days around today. */
export async function loadReleaseRadar(
    userId: string,
    { daysBack, daysAhead }: { daysBack: number; daysAhead: number },
    now: Date = new Date(),
): Promise<ReleaseRadar> {
    const day = suggestionDay(now);
    const window = {
        from: addDays(day, -daysBack),
        to: addDays(day, daysAhead),
    };
    const [lidarr, followed] = await Promise.all([
        loadLidarr(window),
        loadFollowed(userId, window, now),
    ]);
    const [calendar, similarArtistCount] = await Promise.all([
        toCalendarItems(userId, lidarr.releases, followed.avoidedMbids, now),
        countSimilarArtists(lidarr.monitoredMbids),
    ]);
    const items = mergeRadarItems(calendar, followed.items);
    return {
        upcoming: sortByReleaseDateAsc(
            items.filter(({ status }) => status === "upcoming"),
        ),
        recent: sortByReleaseDateDesc(
            items.filter(({ status }) => status !== "upcoming"),
        ),
        isPending: followed.isPending,
        monitoredArtistCount: lidarr.monitoredMbids.size,
        similarArtistCount,
    };
}
