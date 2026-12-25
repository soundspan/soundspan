/**
 * Keeps the recent and announced releases of the artists that listeners follow.
 * All listeners share the stored releases. Only the worker calls MusicBrainz.
 */
import { prisma } from "../../utils/db";
import { acquireRecentReleasesLock } from "../../utils/advisoryLocks";
import { LIBRARY_DISCOGRAPHY_EXCLUDED_TYPES } from "../metadata/discographyFiltering";
import { musicBrainzService } from "../musicbrainz";
import {
    addDays,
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
    /** False when MusicBrainz has more matches than were read. */
    isComplete: boolean;
}

async function lookUpReleases(
    artistMbids: readonly string[],
    window: ReleaseWindow,
): Promise<LookupResult> {
    const found = new Map<string, ReleaseEntry>();
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page += 1) {
        const result = await musicBrainzService.searchArtistReleaseGroups({
            artistMbids,
            from: toDateText(window.from),
            to: toDateText(window.to),
            excludedSecondaryTypes: LIBRARY_DISCOGRAPHY_EXCLUDED_TYPES,
            offset,
        });
        for (const group of result.releaseGroups) {
            const release = toReleaseEntry(group, window);
            if (release) found.set(release.rgMbid, release);
        }
        offset += result.received;
        if (offset >= result.total) {
            return { releases: [...found.values()], isComplete: true };
        }
        if (result.received === 0) break;
    }
    return { releases: [...found.values()], isComplete: false };
}

/** Replace the stored releases of the artists in one transaction. */
async function storeLookup(
    artistMbids: string[],
    { releases, isComplete }: LookupResult,
    now: Date,
): Promise<void> {
    const rgMbids = releases.map(({ rgMbid }) => rgMbid);
    await prisma.$transaction(
        async (tx) => {
            // Lookups can overlap, because releases can have several artists.
            await acquireRecentReleasesLock(tx);
            await tx.recentRelease.deleteMany({
                where: isComplete
                    ? {
                          OR: [
                              { artistMbids: { hasSome: artistMbids } },
                              { rgMbid: { in: rgMbids } },
                          ],
                      }
                    : { rgMbid: { in: rgMbids } },
            });
            await tx.recentRelease.createMany({ data: releases });
            await tx.releaseArtistCheck.deleteMany({
                where: { artistMbid: { in: artistMbids } },
            });
            await tx.releaseArtistCheck.createMany({
                data: artistMbids.map((artistMbid) => ({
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
 * artists and store the answer. A failed lookup keeps the stored releases.
 */
export async function refreshReleases(
    artistMbids: readonly string[],
    now: Date,
): Promise<void> {
    const artists = [...new Set(artistMbids)].slice(0, ARTISTS_PER_LOOKUP);
    if (artists.length === 0) return;
    const window = releaseLookupWindow(suggestionDay(now));
    await storeLookup(artists, await lookUpReleases(artists, window), now);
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
        where: { hiddenAt: null, shownOn: { lt: from } },
    });
}
