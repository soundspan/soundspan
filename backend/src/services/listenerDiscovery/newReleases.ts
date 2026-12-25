/**
 * Serves the releases of artists that a listener follows. It reads stored rows
 * only, so a page load never waits for MusicBrainz.
 */
import { prisma } from "../../utils/db";
import { coverArtService } from "../coverArt";
import {
    loadLibrarySeeds,
    loadTasteProfile,
} from "../listenerTaste/tasteProfile";
import type { TasteProfile } from "../listenerTaste/tasteProfilePolicy";
import {
    peekAlbumCovers,
    resolveAlbumCover,
    type AlbumCoverInput,
} from "../metadata/albumCoverResolver";
import type { ReleaseRadarItem } from "../releaseContracts";
import { findOwnedReleases } from "./ownedReleases";
import { loadArtistWeights } from "./releaseArtists";
import { requestReleaseLookup } from "./releaseLookupJobs";
import {
    addDays,
    drawReleases,
    NEW_RELEASE_DAYS,
    startsRun,
    toDateText,
    type ReleaseEntry,
    type ReleaseWindow,
} from "./releasePolicy";
import { REST_DAYS, suggestionDay } from "./suggestionPolicy";

/** Most releases that one shelf can show. */
export const MAX_NEW_RELEASES = 20;
/** The schedule looks up artists daily, so older data means it was missed. */
const FRESH_DAYS = 2;
/** Most releases read for one listener, the latest ones first. */
const MAX_LISTED = 1_000;

/** Releases that fit a listener, not in the library and not hidden. */
interface FollowedReleases {
    releases: ReleaseEntry[];
    weights: Map<string, number>;
    /** True while an artist was never looked up, or not for days. */
    needsLookup: boolean;
    /** True while an artist waits for its first lookup, so more can follow. */
    isPending: boolean;
}

async function findReleases(
    userId: string,
    weights: ReadonlyMap<string, number>,
    avoidedMbids: ReadonlySet<string>,
    { from, to }: ReleaseWindow,
): Promise<ReleaseEntry[]> {
    const releases = await prisma.recentRelease.findMany({
        where: {
            releaseDate: { gte: from, lte: to },
            artistMbids: { hasSome: [...weights.keys()] },
        },
        orderBy: [{ releaseDate: "desc" }, { rgMbid: "asc" }],
        take: MAX_LISTED,
    });
    const wanted = releases.filter(
        ({ artistMbids }) => !artistMbids.some((id) => avoidedMbids.has(id)),
    );
    const [owned, hidden] = await Promise.all([
        findOwnedReleases(wanted),
        findHiddenReleases(
            userId,
            wanted.map(({ rgMbid }) => rgMbid),
        ),
    ]);
    return wanted.filter(
        ({ rgMbid }) => !owned.has(rgMbid) && !hidden.has(rgMbid),
    );
}

/** Release-group ids among `rgMbids` that the listener hid. */
export async function findHiddenReleases(
    userId: string,
    rgMbids: readonly string[],
): Promise<Set<string>> {
    const rows = await prisma.listenerRelease.findMany({
        where: {
            userId,
            rgMbid: { in: [...rgMbids] },
            hiddenAt: { not: null },
        },
        select: { rgMbid: true },
    });
    return new Set(rows.map(({ rgMbid }) => rgMbid));
}

/** How recent the stored releases of the followed artists are. */
async function readFreshness(
    weights: ReadonlyMap<string, number>,
    now: Date,
): Promise<{ needsLookup: boolean; hasNewArtist: boolean }> {
    const checks = await prisma.releaseArtistCheck.findMany({
        where: { artistMbid: { in: [...weights.keys()] } },
        select: { checkedAt: true },
    });
    const oldest = addDays(now, -FRESH_DAYS);
    const hasNewArtist = checks.length < weights.size;
    return {
        hasNewArtist,
        needsLookup:
            hasNewArtist || checks.some(({ checkedAt }) => checkedAt < oldest),
    };
}

/**
 * Load the releases inside the window by the artists that the listener follows.
 * The largest artists of the library join in when those have released nothing.
 */
export async function loadFollowedReleases(
    userId: string,
    profile: TasteProfile,
    window: ReleaseWindow,
    now: Date,
): Promise<FollowedReleases> {
    const find = (weights: ReadonlyMap<string, number>) =>
        findReleases(userId, weights, profile.avoidedMbids, window);
    const weights = await loadArtistWeights(profile.seeds);
    // Read this first. A lookup that ends in between then shows up as pending,
    // and not as an artist without releases.
    const { needsLookup, hasNewArtist } = await readFreshness(weights, now);
    const releases = await find(weights);
    const day = suggestionDay(now);
    const hasReleased = releases.some(({ releaseDate }) => releaseDate <= day);
    if (hasReleased || hasNewArtist) {
        const isPending = hasNewArtist;
        return { releases, weights, needsLookup, isPending };
    }
    const libraryWeights = await loadArtistWeights(
        await loadLibrarySeeds(profile.knownKeys),
    );
    const library = await readFreshness(libraryWeights, now);
    const all = [...releases, ...(await find(libraryWeights))];
    const distinct = new Map(all.map((release) => [release.rgMbid, release]));
    return {
        releases: [...distinct.values()],
        weights: new Map([...libraryWeights, ...weights]),
        needsLookup: needsLookup || library.needsLookup,
        isPending: library.hasNewArtist,
    };
}

const toCoverInput = (release: ReleaseEntry): AlbumCoverInput => ({
    artistName: release.artistName,
    albumTitle: release.title,
    rgMbid: release.rgMbid,
});

/** Turn releases into API items. Covers come from the cache only. */
export async function toRadarItems(
    releases: readonly ReleaseEntry[],
    day: Date,
): Promise<ReleaseRadarItem[]> {
    const covers = await peekAlbumCovers(releases.map(toCoverInput));
    return releases.map((release, index) => {
        const isUpcoming = release.releaseDate > day;
        return {
            id: release.rgMbid,
            title: release.title,
            artistName: release.artistName,
            artistCredit: release.artistCredit,
            artistMbid: release.artistMbids[0],
            albumMbid: release.rgMbid,
            type: release.primaryType,
            releaseDate: toDateText(release.releaseDate),
            coverUrl: covers[index] ?? null,
            coverPending: covers[index] === undefined,
            source: "musicbrainz",
            status: isUpcoming ? "upcoming" : "released",
            inLibrary: false,
            canDownload: !isUpcoming,
        };
    });
}

async function loadShownDays(
    userId: string,
    releases: readonly ReleaseEntry[],
): Promise<Map<string, Date>> {
    const rows = await prisma.listenerRelease.findMany({
        where: {
            userId,
            rgMbid: { in: releases.map(({ rgMbid }) => rgMbid) },
        },
    });
    return new Map(
        rows.flatMap(({ rgMbid, shownOn }) =>
            shownOn ? [[rgMbid, shownOn] as const] : [],
        ),
    );
}

/** Remember the day on which each release starts its run on the shelf. */
async function markShown(
    userId: string,
    rgMbids: readonly string[],
    day: Date,
): Promise<void> {
    if (rgMbids.length === 0) return;
    await prisma.listenerRelease.createMany({
        data: rgMbids.map((rgMbid) => ({ userId, rgMbid, shownOn: day })),
        skipDuplicates: true,
    });
    await prisma.listenerRelease.updateMany({
        where: {
            userId,
            rgMbid: { in: [...rgMbids] },
            OR: [
                { shownOn: null },
                { shownOn: { lte: addDays(day, -REST_DAYS) } },
            ],
        },
        data: { shownOn: day },
    });
}

/** Draw today's shelf of new releases without marking them as shown. */
async function drawShelf(
    userId: string,
    profile: TasteProfile,
    now: Date,
    size: number,
) {
    const day = suggestionDay(now);
    const { releases, weights, ...state } = await loadFollowedReleases(
        userId,
        profile,
        { from: addDays(day, -NEW_RELEASE_DAYS), to: day },
        now,
    );
    const shownOn = await loadShownDays(userId, releases);
    const shelf = drawReleases({
        releases,
        weights,
        shownOn,
        userId,
        day,
        size,
    });
    return { shelf, shownOn, ...state };
}

/** Today's new releases for the listener. */
export async function listNewReleases(
    userId: string,
    limit: number,
    now: Date = new Date(),
): Promise<{ releases: ReleaseRadarItem[]; isPending: boolean }> {
    const day = suggestionDay(now);
    const profile = await loadTasteProfile(userId, now);
    const { shelf, shownOn, needsLookup, isPending } = await drawShelf(
        userId,
        profile,
        now,
        limit,
    );
    const started = shelf
        .map(({ rgMbid }) => rgMbid)
        .filter((rgMbid) => startsRun(shownOn.get(rgMbid), day));
    const [releases] = await Promise.all([
        toRadarItems(shelf, day),
        markShown(userId, started, day),
        needsLookup ? requestReleaseLookup(userId) : undefined,
    ]);
    return { releases, isPending };
}

/** Albums whose covers the next visit needs. */
export async function listShelfCovers(
    userId: string,
    profile: TasteProfile,
    now: Date,
): Promise<AlbumCoverInput[]> {
    const { shelf } = await drawShelf(userId, profile, now, MAX_NEW_RELEASES);
    return shelf.map(toCoverInput);
}

/** Hide a release from the listener for good, or show it again. */
export async function setReleaseHidden(
    userId: string,
    rgMbid: string,
    hidden: boolean,
): Promise<void> {
    if (!hidden) {
        await prisma.listenerRelease.updateMany({
            where: { userId, rgMbid },
            data: { hiddenAt: null },
        });
        return;
    }
    const hiddenAt = new Date();
    await prisma.listenerRelease.upsert({
        where: { userId_rgMbid: { userId, rgMbid } },
        create: { userId, rgMbid, hiddenAt },
        update: { hiddenAt },
    });
}

/**
 * Look up the cover of a release by its id, then by its name. The stored
 * releases are left out of it, because the answer could then tell which artists
 * other listeners follow. The name is looked up alone, so a wrong pair of id and
 * name cannot end up in the shared cover cache.
 */
export async function findReleaseCover(
    rgMbid: string,
    name: { artistName: string; albumTitle: string },
): Promise<string | null> {
    const cover = await coverArtService.getCoverArt(rgMbid);
    return cover ?? (await resolveAlbumCover(name))?.url ?? null;
}
