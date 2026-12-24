/**
 * Serves "Recommended For You": artists outside the library that fit the
 * listener. The first read of a day draws the shelf from stored rows and keeps
 * it, so a page load never contacts a provider.
 */
import type { ListenerSuggestion, Prisma } from "@prisma/client";
import {
    acquireUserScopedLock,
    USER_LOCK_NAMESPACES,
} from "../../utils/advisoryLocks";
import { prisma } from "../../utils/db";
import { PLAYABLE_ARTIST_WHERE } from "../listenerTaste/playableArtists";
import { loadTasteProfile } from "../listenerTaste/tasteProfile";
import type {
    TasteProfile,
    TasteSeed,
} from "../listenerTaste/tasteProfilePolicy";
import {
    peekArtistImages,
    resolveArtistImage,
} from "../metadata/artistImageResolver";
import {
    drawShelf,
    parseSimilarArtists,
    scoreCandidates,
    suggestionDay,
    type SeedNeighbors,
    type SuggestionCandidate,
} from "./suggestionPolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Most artists that one shelf can show. */
export const MAX_SUGGESTIONS = 20;
/** Artists drawn per day. The surplus replaces hidden and acquired ones. */
const SHELF_SIZE = 40;
/** Strongest artists whose similar artists are read. */
export const MAX_SEEDS = 40;
/** Days after which a row that is not hidden is forgotten. */
const RETENTION_DAYS = 90;

/** One suggested artist as the API returns it. */
export interface ArtistSuggestion {
    id: string;
    name: string;
    mbid: string | null;
    coverArt: string | null;
    /** True while no lookup has decided whether a picture exists. */
    coverPending: boolean;
    reason: string;
    reasonArtist: string;
}

const similarSelect = {
    id: true,
    normalizedName: true,
    similarArtistsJson: true,
} satisfies Prisma.ArtistSelect;

/** Read the stored similar artists of the strongest seeds. */
async function loadNeighbors(
    seeds: readonly TasteSeed[],
): Promise<SeedNeighbors[]> {
    const strongest = seeds.slice(0, MAX_SEEDS);
    const rows = await prisma.artist.findMany({
        where: {
            OR: [
                { id: { in: strongest.flatMap((s) => s.artistId ?? []) } },
                { normalizedName: { in: strongest.map(({ key }) => key) } },
            ],
        },
        select: similarSelect,
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    const byName = new Map(rows.map((row) => [row.normalizedName, row]));
    return strongest.map((seed) => {
        const row = byId.get(seed.artistId ?? "") ?? byName.get(seed.key);
        return { seed, similar: parseSimilarArtists(row?.similarArtistsJson) };
    });
}

/** Keys among `artists` that the library already has. */
async function findOwnedKeys(
    artists: readonly { key: string; mbid: string | null }[],
): Promise<Set<string>> {
    if (artists.length === 0) return new Set();
    const rows = await prisma.artist.findMany({
        where: {
            AND: [
                {
                    OR: [
                        { normalizedName: { in: artists.map((a) => a.key) } },
                        { mbid: { in: artists.flatMap((a) => a.mbid ?? []) } },
                    ],
                },
                { OR: [PLAYABLE_ARTIST_WHERE, { ownedAlbums: { some: {} } }] },
            ],
        },
        select: { normalizedName: true, mbid: true },
    });
    const names = new Set(rows.map((row) => row.normalizedName));
    const mbids = new Set(rows.map((row) => row.mbid));
    return new Set(
        artists
            .filter(({ key, mbid }) => names.has(key) || mbids.has(mbid ?? ""))
            .map(({ key }) => key),
    );
}

async function drawToday(
    userId: string,
    profile: TasteProfile,
    day: Date,
): Promise<SuggestionCandidate[]> {
    const [neighbors, history] = await Promise.all([
        loadNeighbors(profile.seeds),
        prisma.listenerSuggestion.findMany({
            where: { userId },
            select: { artistKey: true, shownOn: true, hiddenAt: true },
        }),
    ]);
    const hidden = new Set(
        history.flatMap((row) => (row.hiddenAt ? [row.artistKey] : [])),
    );
    const candidates = scoreCandidates(neighbors, profile);
    const owned = await findOwnedKeys(candidates);
    return drawShelf({
        candidates: candidates.filter(
            ({ key }) => !owned.has(key) && !hidden.has(key),
        ),
        shownOn: new Map(history.map((row) => [row.artistKey, row.shownOn])),
        userId,
        day,
        size: SHELF_SIZE,
    });
}

/** Write the shelf unless another request stored one for the day first. */
async function storeShelf(
    userId: string,
    shelf: readonly SuggestionCandidate[],
    day: Date,
): Promise<void> {
    await prisma.$transaction(async (tx) => {
        await acquireUserScopedLock(
            tx,
            USER_LOCK_NAMESPACES.suggestionShelf,
            userId,
        );
        const stored = await tx.listenerSuggestion.count({
            where: { userId, shownOn: day },
        });
        if (stored > 0) return;
        await tx.listenerSuggestion.deleteMany({
            where: {
                userId,
                hiddenAt: null,
                shownOn: {
                    lt: new Date(day.getTime() - RETENTION_DAYS * DAY_MS),
                },
            },
        });
        for (const [position, candidate] of shelf.entries()) {
            const row = {
                artistName: candidate.name,
                artistMbid: candidate.mbid,
                reason: candidate.reason,
                reasonArtist: candidate.reasonArtist,
                position,
                shownOn: day,
            };
            await tx.listenerSuggestion.upsert({
                where: {
                    userId_artistKey: { userId, artistKey: candidate.key },
                },
                create: { userId, artistKey: candidate.key, ...row },
                update: row,
            });
        }
    });
}

const readShelf = (userId: string, day: Date) =>
    prisma.listenerSuggestion.findMany({
        where: { userId, shownOn: day },
        orderBy: { position: "asc" },
    });

/** Read today's shelf, drawing it first when the day has none. */
async function loadShelf(
    userId: string,
    now: Date,
    profile?: TasteProfile,
): Promise<ListenerSuggestion[]> {
    const day = suggestionDay(now);
    const stored = await readShelf(userId, day);
    if (stored.length > 0) return stored;
    const shelf = await drawToday(
        userId,
        profile ?? (await loadTasteProfile(userId, now)),
        day,
    );
    if (shelf.length === 0) return [];
    await storeShelf(userId, shelf, day);
    return readShelf(userId, day);
}

/** Rows that can still be shown: not hidden and not in the library since. */
async function keepShowable(
    rows: readonly ListenerSuggestion[],
    limit: number,
): Promise<ListenerSuggestion[]> {
    const visible = rows.filter((row) => row.hiddenAt === null);
    const owned = await findOwnedKeys(
        visible.map((row) => ({ key: row.artistKey, mbid: row.artistMbid })),
    );
    return visible.filter((row) => !owned.has(row.artistKey)).slice(0, limit);
}

/** Today's suggestions for the listener, best guess of the day first. */
export async function listArtistSuggestions(
    userId: string,
    limit: number,
    now: Date = new Date(),
): Promise<ArtistSuggestion[]> {
    const rows = await keepShowable(await loadShelf(userId, now), limit);
    const images = await peekArtistImages(rows.map((row) => row.artistName));
    return rows.map((row) => {
        const image = images.get(row.artistName);
        return {
            id: row.id,
            name: row.artistName,
            mbid: row.artistMbid,
            coverArt: image ?? null,
            coverPending: image === undefined,
            reason: row.reason,
            reasonArtist: row.reasonArtist,
        };
    });
}

/**
 * Hide a suggested artist for good, or show it again. Returns false when the
 * listener has no such suggestion.
 */
export async function setSuggestionHidden(
    userId: string,
    id: string,
    hidden: boolean,
): Promise<boolean> {
    const { count } = await prisma.listenerSuggestion.updateMany({
        where: { id, userId },
        data: { hiddenAt: hidden ? new Date() : null },
    });
    return count > 0;
}

/** Look up the picture of one of the listener's own suggestions. */
export async function findSuggestionImage(
    userId: string,
    id: string,
): Promise<{ coverArt: string | null } | null> {
    const row = await prisma.listenerSuggestion.findFirst({
        where: { id, userId },
        select: { artistName: true, artistMbid: true },
    });
    if (!row) return null;
    const image = await resolveArtistImage({
        artistName: row.artistName,
        mbid: row.artistMbid,
    });
    return { coverArt: image?.url ?? null };
}

/** Draw today's shelf ahead of the visit. Returns the artists it shows. */
export async function prepareArtistSuggestions(
    userId: string,
    profile: TasteProfile,
    now: Date,
): Promise<{ artistName: string; mbid: string | null }[]> {
    const rows = await keepShowable(
        await loadShelf(userId, now, profile),
        MAX_SUGGESTIONS,
    );
    return rows.map((row) => ({
        artistName: row.artistName,
        mbid: row.artistMbid,
    }));
}
