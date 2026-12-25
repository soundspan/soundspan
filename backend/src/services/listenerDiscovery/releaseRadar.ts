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
import {
    addDays,
    hasAvoidedArtist,
    type AvoidedArtists,
    type ReleaseWindow,
} from "./releasePolicy";
import { suggestionDay } from "./suggestionPolicy";

const log = logger.child("ReleaseRadar");
/** The page shows stored releases without Lidarr when Lidarr is slower. */
const LIDARR_BUDGET_MS = 8_000;
const MAX_SIMILAR_ARTISTS = 50;
/** Most calendar releases that are listed, those closest to today first. */
const MAX_CALENDAR_RELEASES = 1_000;

/** Response of `GET /api/releases/radar`. */
export interface ReleaseRadar {
    upcoming: ReleaseRadarItem[];
    recent: ReleaseRadarItem[];
    /** True while an artist waits for its first lookup, so more can follow. */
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

/**
 * What MusicBrainz says about calendar releases. Use it for decisions only. In a
 * response it could tell which artists other listeners follow.
 */
async function loadStoredReleases(rgMbids: string[]) {
    const rows = await prisma.recentRelease.findMany({
        where: { rgMbid: { in: rgMbids } },
        select: { rgMbid: true, primaryType: true, artistMbids: true },
    });
    return new Map(rows.map((row) => [row.rgMbid, row]));
}

/** Calendar releases with normalized ids, all known artists and the type. */
async function describeCalendar(
    releases: readonly CalendarRelease[],
    now: Date,
) {
    const distance = ({ releaseDate }: CalendarRelease) =>
        Math.abs(new Date(releaseDate).getTime() - now.getTime());
    const known = releases
        .filter(
            ({ albumMbid, releaseDate }) =>
                albumMbid && !Number.isNaN(Date.parse(releaseDate)),
        )
        .sort((left, right) => distance(left) - distance(right))
        .slice(0, MAX_CALENDAR_RELEASES)
        .map((release) => ({
            ...release,
            albumMbid: release.albumMbid.toLowerCase(),
        }));
    const stored = await loadStoredReleases(
        known.map(({ albumMbid }) => albumMbid),
    );
    return known.map((release) => {
        const { albumMbid, title, artistName, artistMbid } = release;
        const match = stored.get(albumMbid);
        const own = artistMbid ? [artistMbid.toLowerCase()] : [];
        return {
            release,
            identity: {
                rgMbid: albumMbid,
                title,
                artistName,
                artistMbids: [...own, ...(match?.artistMbids ?? [])],
                primaryType: match?.primaryType ?? null,
            },
        };
    });
}

async function toCalendarItems(
    userId: string,
    releases: readonly CalendarRelease[],
    avoided: AvoidedArtists,
    now: Date,
): Promise<ReleaseRadarItem[]> {
    const entries = (await describeCalendar(releases, now)).filter(
        ({ identity }) => !hasAvoidedArtist(identity, avoided),
    );
    const identities = entries.map(({ identity }) => identity);
    const [owned, hidden] = await Promise.all([
        findOwnedReleases(identities),
        findHiddenReleases(
            userId,
            identities.map(({ rgMbid }) => rgMbid),
        ),
    ]);
    return entries
        .filter(({ identity }) => !hidden.has(identity.rgMbid))
        .map(({ release }) =>
            mapCalendarReleaseToRadarItem(release, now, owned),
        );
}

async function loadFollowed(userId: string, window: ReleaseWindow, now: Date) {
    const profile = await loadTasteProfile(userId, now);
    if (!config.features.discovery) {
        return { items: [], isPending: false, profile };
    }
    const { releases, needsLookup, isPending } = await loadFollowedReleases(
        userId,
        profile,
        window,
        now,
    );
    if (needsLookup) await requestReleaseLookup(userId);
    const items = await toRadarItems(releases, suggestionDay(now));
    return { items, isPending, profile };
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
        toCalendarItems(userId, lidarr.releases, followed.profile, now),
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
