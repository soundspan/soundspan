/**
 * Keeps the recent and announced releases of the artists that listeners follow.
 * All listeners share the stored releases. Only the worker calls MusicBrainz.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "../../utils/db";
import { acquireRecentReleasesLock } from "../../utils/advisoryLocks";
import { LIBRARY_DISCOGRAPHY_EXCLUDED_TYPES } from "../metadata/discographyFiltering";
import { musicBrainzService } from "../musicbrainz";
import {
    addDays,
    isReadableGroup,
    releaseLookupWindow,
    toDateText,
    toReleaseEntry,
    type ReleaseEntry,
    type ReleaseWindow,
} from "./releasePolicy";
import { suggestionDay } from "./suggestionPolicy";

/** Artists that one MusicBrainz query covers. */
export const ARTISTS_PER_LOOKUP = 25;
/** Result pages read per query. */
const MAX_PAGES = 5;
/** An artist is looked up again after this time, so about once a day. */
const RECHECK_MS = 20 * 60 * 60 * 1000;
/** Days after which an artist that nobody follows any more is forgotten. */
const CHECK_RETENTION_DAYS = 30;
const STORE_TIMEOUT_MS = 30_000;

/** Artists whose stored releases are missing or old, longest waiting first. */
export async function findDueArtists(
    artistMbids: readonly string[],
    now: Date,
): Promise<string[]> {
    const checks = await prisma.releaseArtistCheck.findMany({
        where: { artistMbid: { in: [...artistMbids] } },
    });
    const checkedAt = new Map(
        checks.map((row) => [row.artistMbid, row.checkedAt.getTime()]),
    );
    const newestDue = now.getTime() - RECHECK_MS;
    return [...new Set(artistMbids)]
        .map((mbid) => ({ mbid, checked: checkedAt.get(mbid) ?? 0 }))
        .filter(({ checked }) => checked <= newestDue)
        .sort((left, right) => left.checked - right.checked)
        .map(({ mbid }) => mbid);
}

interface LookupResult {
    releases: ReleaseEntry[];
    /** False when MusicBrainz has matches that were not read. */
    isComplete: boolean;
}

/** Returns null when the answer is too long and fewer artists would help. */
async function lookUpReleases(
    artistMbids: readonly string[],
    window: ReleaseWindow,
    deadlineMs: number,
): Promise<LookupResult | null> {
    const found = new Map<string, ReleaseEntry>();
    let offset = 0;
    // Every entry must be read once. A gap or a repeated entry can stand for a
    // stored release that is missing here, so nothing is deleted then.
    const listed = new Set<string>();
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await musicBrainzService.searchArtistReleaseGroups({
            artistMbids,
            from: toDateText(window.from),
            to: toDateText(window.to),
            excludedSecondaryTypes: LIBRARY_DISCOGRAPHY_EXCLUDED_TYPES,
            offset,
            deadlineMs,
        });
        const isTooLong = result.total > MAX_PAGES * result.pageSize;
        if (isTooLong && artistMbids.length > 1) return null;
        for (const group of result.releaseGroups) {
            if (isReadableGroup(group)) listed.add(group.id);
            const release = toReleaseEntry(group, window);
            if (release) found.set(release.rgMbid, release);
        }
        offset += result.received;
        if (offset >= result.total) {
            return {
                releases: [...found.values()],
                isComplete: listed.size === offset,
            };
        }
        if (result.received === 0) break;
    }
    return { releases: [...found.values()], isComplete: false };
}

/** Artists of the rows that a newer lookup than the one of `now` stored. */
async function findNewerArtists(
    tx: Prisma.TransactionClient,
    artistMbids: Iterable<string>,
    now: Date,
): Promise<Set<string>> {
    const rows = await tx.releaseArtistCheck.findMany({
        where: {
            artistMbid: { in: [...new Set(artistMbids)] },
            checkedAt: { gt: now },
        },
        select: { artistMbid: true },
    });
    return new Set(rows.map(({ artistMbid }) => artistMbid));
}

/**
 * Replace the stored releases of the artists in one transaction. A release with
 * an artist that a newer lookup already stored keeps that answer.
 */
async function storeLookup(
    artistMbids: readonly string[],
    { releases, isComplete }: LookupResult,
    now: Date,
): Promise<void> {
    const isListed = { rgMbid: { in: releases.map((r) => r.rgMbid) } };
    const isTheirs = { artistMbids: { hasSome: [...artistMbids] } };
    const isAffected = { OR: isComplete ? [isListed, isTheirs] : [isListed] };
    await prisma.$transaction(
        async (tx) => {
            // Lookups can overlap, because releases can have several artists.
            await acquireRecentReleasesLock(tx);
            const stored = await tx.recentRelease.findMany({
                where: isAffected,
                select: { rgMbid: true, artistMbids: true },
            });
            const credited = [...stored, ...releases].flatMap(
                (release) => release.artistMbids,
            );
            const newer = await findNewerArtists(
                tx,
                [...artistMbids, ...credited],
                now,
            );
            const isOpen = (release: { artistMbids: string[] }) =>
                !release.artistMbids.some((mbid) => newer.has(mbid));
            const artists = artistMbids.filter((mbid) => !newer.has(mbid));
            const replaced = stored.filter(isOpen).map((r) => r.rgMbid);
            await tx.recentRelease.deleteMany({
                where: { rgMbid: { in: replaced } },
            });
            // A row that is still there has a newer credit with other artists.
            await tx.recentRelease.createMany({
                data: releases.filter(isOpen),
                skipDuplicates: true,
            });
            await tx.releaseArtistCheck.deleteMany({
                where: { artistMbid: { in: artists } },
            });
            await tx.releaseArtistCheck.createMany({
                data: artists.map((artistMbid) => ({
                    artistMbid,
                    checkedAt: now,
                })),
            });
        },
        { timeout: STORE_TIMEOUT_MS },
    );
}

/**
 * Ask MusicBrainz for the releases of at most {@link ARTISTS_PER_LOOKUP}
 * artists and store the answer. Artists with too many releases for one answer
 * are asked for in smaller groups. A failed lookup keeps the stored releases.
 * No query starts after the deadline.
 */
export async function refreshReleases(
    artistMbids: readonly string[],
    now: Date,
    deadlineMs = Number.POSITIVE_INFINITY,
): Promise<void> {
    const window = releaseLookupWindow(suggestionDay(now));
    const groups = [[...new Set(artistMbids)].slice(0, ARTISTS_PER_LOOKUP)];
    // Every split makes the groups smaller, so this ends at single artists.
    for (let group = groups.pop(); group; group = groups.pop()) {
        if (group.length === 0) continue;
        const result = await lookUpReleases(group, window, deadlineMs);
        if (result) {
            await storeLookup(group, result, now);
            continue;
        }
        const half = Math.ceil(group.length / 2);
        groups.push(group.slice(half), group.slice(0, half));
    }
}

/** Drop releases that are no longer new and artists that nobody follows. */
export async function pruneReleases(now: Date): Promise<void> {
    const day = suggestionDay(now);
    const { from } = releaseLookupWindow(day);
    await prisma.recentRelease.deleteMany({
        where: { releaseDate: { lt: from } },
    });
    await prisma.releaseArtistCheck.deleteMany({
        where: { checkedAt: { lt: addDays(day, -CHECK_RETENTION_DAYS) } },
    });
    // Hidden releases stay. Lidarr can list them for longer.
    await prisma.listenerRelease.deleteMany({
        where: {
            hiddenAt: null,
            // Undoing a hidden release can leave a row without any state.
            OR: [{ shownOn: null }, { shownOn: { lt: from } }],
        },
    });
}
