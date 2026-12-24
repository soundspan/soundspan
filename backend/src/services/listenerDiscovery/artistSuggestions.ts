/**
 * Serves "Recommended For You": artists outside the library that fit the
 * listener. The first read of a day draws the shelf from stored rows and keeps
 * it, so a page load never contacts a provider.
 */
import { Prisma, type ListenerSuggestion } from "@prisma/client";
import {
    acquireUserScopedLock,
    USER_LOCK_NAMESPACES,
} from "../../utils/advisoryLocks";
import { prisma } from "../../utils/db";
import { PLAYABLE_ARTIST_WHERE } from "../listenerTaste/playableArtists";
import {
    loadLibrarySeeds,
    loadTasteProfile,
} from "../listenerTaste/tasteProfile";
import {
    artistKey,
    type TasteProfile,
    type TasteSeed,
} from "../listenerTaste/tasteProfilePolicy";
import {
    peekArtistImages,
    resolveArtistImage,
} from "../metadata/artistImageResolver";
import {
    drawShelf,
    lastShownDays,
    parseSimilarArtists,
    scoreCandidates,
    selectEligible,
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
/** Strongest artists checked for stored similar artists. */
const MAX_CHECKED_SEEDS = 400;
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

const isRow = (seeds: readonly TasteSeed[]): Prisma.ArtistWhereInput => ({
    OR: [
        { id: { in: seeds.flatMap((seed) => seed.artistId ?? []) } },
        { normalizedName: { in: seeds.map(({ key }) => key) } },
    ],
});

/**
 * Read the stored similar artists of the strongest seeds that have any. Many
 * seeds can have none, such as artists that were only streamed.
 */
async function loadNeighbors(
    seeds: readonly TasteSeed[],
): Promise<SeedNeighbors[]> {
    const checked = seeds.slice(0, MAX_CHECKED_SEEDS);
    if (checked.length === 0) return [];
    const rows = await prisma.artist.findMany({
        where: {
            AND: [
                isRow(checked),
                { similarArtistsJson: { not: Prisma.DbNull } },
            ],
        },
        select: { id: true, normalizedName: true },
    });
    const ids = new Map([
        ...rows.map((row) => [row.normalizedName, row.id] as const),
        ...rows.map((row) => [row.id, row.id] as const),
    ]);
    const usable = checked
        .flatMap((seed) => {
            const id = ids.get(seed.artistId ?? "") ?? ids.get(seed.key);
            return id ? [{ seed, id }] : [];
        })
        .slice(0, MAX_SEEDS);
    const stored = await prisma.artist.findMany({
        where: { id: { in: usable.map(({ id }) => id) } },
        select: { id: true, similarArtistsJson: true },
    });
    const similar = new Map(
        stored.map((row) => [
            row.id,
            parseSimilarArtists(row.similarArtistsJson),
        ]),
    );
    return usable.map(({ seed, id }) => ({
        seed,
        similar: similar.get(id) ?? [],
    }));
}

/** Identity of an artist that may lack a library row. */
interface ArtistIdentity {
    key: string;
    name: string;
    mbid: string | null;
}

/** Artists of the shared library, or of the listener's liked provider songs. */
function inLibraryOf(userId: string): Prisma.ArtistWhereInput {
    const liked = { some: { likedBy: { some: { userId } } } };
    return {
        OR: [
            PLAYABLE_ARTIST_WHERE,
            { ownedAlbums: { some: {} } },
            { tracksTidal: liked },
            { tracksYtMusic: liked },
            // A provider song can name its artist through its album only.
            { albums: { some: { tracksTidal: liked } } },
            { albums: { some: { tracksYtMusic: liked } } },
        ],
    };
}

/** Keys among `artists` that the listener's library already has. */
async function findOwnedKeys(
    userId: string,
    artists: readonly ArtistIdentity[],
): Promise<Set<string>> {
    if (artists.length === 0) return new Set();
    const rows = await prisma.artist.findMany({
        where: {
            AND: [
                {
                    OR: [
                        { normalizedName: { in: artists.map((a) => a.key) } },
                        // A corrected name can differ from its stored key.
                        { name: { in: artists.map((a) => a.name) } },
                        { mbid: { in: artists.flatMap((a) => a.mbid ?? []) } },
                    ],
                },
                inLibraryOf(userId),
            ],
        },
        select: { name: true, normalizedName: true, mbid: true },
    });
    const names = new Set(
        rows.flatMap((row) => [row.normalizedName, artistKey(row.name)]),
    );
    const mbids = new Set(rows.map((row) => row.mbid));
    return new Set(
        artists
            .filter(({ key, mbid }) => names.has(key) || mbids.has(mbid ?? ""))
            .map(({ key }) => key),
    );
}

/** Candidates that the library lacks and the listener did not hide. */
async function findCandidates(
    userId: string,
    seeds: readonly TasteSeed[],
    profile: TasteProfile,
): Promise<{ candidates: SuggestionCandidate[]; shownOn: Map<string, Date> }> {
    const scored = scoreCandidates(await loadNeighbors(seeds));
    const [owned, history] = await Promise.all([
        findOwnedKeys(userId, scored),
        prisma.listenerSuggestion.findMany({
            where: {
                userId,
                OR: [
                    { artistKey: { in: scored.map(({ key }) => key) } },
                    { artistMbid: { in: scored.flatMap((c) => c.mbid ?? []) } },
                ],
            },
            select: {
                artistKey: true,
                artistMbid: true,
                shownOn: true,
                hiddenAt: true,
            },
        }),
    ]);
    const hidden = new Set(
        history.flatMap((row) =>
            row.hiddenAt ? [row.artistKey, row.artistMbid] : [],
        ),
    );
    return {
        candidates: selectEligible(
            scored,
            ({ key, mbid }) =>
                profile.knownKeys.has(key) ||
                owned.has(key) ||
                hidden.has(key) ||
                (mbid !== null &&
                    (hidden.has(mbid) || profile.knownMbids.has(mbid))),
        ),
        shownOn: lastShownDays(scored, history),
    };
}

async function drawToday(
    userId: string,
    profile: TasteProfile,
    day: Date,
): Promise<SuggestionCandidate[]> {
    let found = await findCandidates(userId, profile.seeds, profile);
    if (found.candidates.length === 0) {
        const librarySeeds = await loadLibrarySeeds(profile.knownKeys);
        found = await findCandidates(userId, librarySeeds, profile);
    }
    return drawShelf({ ...found, userId, day, size: SHELF_SIZE });
}

/** MusicBrainz ids on the shelf that the listener hid since it was drawn. */
async function findHiddenMbids(
    tx: Prisma.TransactionClient,
    userId: string,
    shelf: readonly SuggestionCandidate[],
): Promise<Set<string | null>> {
    const rows = await tx.listenerSuggestion.findMany({
        where: {
            userId,
            hiddenAt: { not: null },
            artistMbid: { in: shelf.flatMap(({ mbid }) => mbid ?? []) },
        },
        select: { artistMbid: true },
    });
    return new Set(rows.map((row) => row.artistMbid));
}

/**
 * Write the shelf unless one for this day or a later day exists. A draw that
 * started before midnight must not take rows from the next shelf.
 */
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
            where: { userId, shelfDay: { gte: day } },
        });
        if (stored > 0) return;
        const hidden = await findHiddenMbids(tx, userId, shelf);
        const allowed = shelf.filter(({ mbid }) => !hidden.has(mbid));
        for (const [position, candidate] of allowed.entries()) {
            const row = {
                artistName: candidate.name,
                artistMbid: candidate.mbid,
                reason: candidate.reason,
                reasonArtist: candidate.reasonArtist,
                position,
                shelfDay: day,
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

/** Read the newest shelf of the day or later. */
async function readShelf(
    userId: string,
    day: Date,
): Promise<ListenerSuggestion[]> {
    const rows = await prisma.listenerSuggestion.findMany({
        where: { userId, shelfDay: { gte: day } },
        orderBy: [{ shelfDay: "desc" }, { position: "asc" }],
    });
    const newest = rows[0]?.shelfDay.getTime();
    return rows.filter((row) => row.shelfDay.getTime() === newest);
}

/** Read today's shelf, drawing it first when the day has none. */
async function loadShelf(
    userId: string,
    day: Date,
    loadProfile: () => Promise<TasteProfile>,
): Promise<ListenerSuggestion[]> {
    const stored = await readShelf(userId, day);
    if (stored.length > 0) return stored;
    const shelf = await drawToday(userId, await loadProfile(), day);
    if (shelf.length === 0) return [];
    await storeShelf(userId, shelf, day);
    return readShelf(userId, day);
}

/** Rows that can still be shown: not hidden and not in the library since. */
async function keepShowable(
    userId: string,
    rows: readonly ListenerSuggestion[],
    limit: number,
): Promise<ListenerSuggestion[]> {
    const visible = rows.filter((row) => row.hiddenAt === null);
    const owned = await findOwnedKeys(
        userId,
        visible.map((row) => ({
            key: row.artistKey,
            name: row.artistName,
            mbid: row.artistMbid,
        })),
    );
    return visible.filter((row) => !owned.has(row.artistKey)).slice(0, limit);
}

/** Remember what the listener received, so that those artists rest. */
async function markShown(rows: readonly ListenerSuggestion[]): Promise<void> {
    const day = rows[0]?.shelfDay;
    const ids = rows
        .filter((row) => row.shownOn?.getTime() !== day?.getTime())
        .map((row) => row.id);
    if (ids.length === 0) return;
    await prisma.listenerSuggestion.updateMany({
        where: {
            id: { in: ids },
            // A late request of an earlier day must not move the date back.
            OR: [{ shownOn: null }, { shownOn: { lt: day } }],
        },
        data: { shownOn: day },
    });
}

/** Today's suggestions for the listener. */
export async function listArtistSuggestions(
    userId: string,
    limit: number,
    now: Date = new Date(),
): Promise<ArtistSuggestion[]> {
    const shelf = await loadShelf(userId, suggestionDay(now), () =>
        loadTasteProfile(userId, now),
    );
    const rows = await keepShowable(userId, shelf, limit);
    const [images] = await Promise.all([
        peekArtistImages(rows.map((row) => row.artistName)),
        markShown(rows),
    ]);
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
    return prisma.$transaction(async (tx) => {
        // A draw must see the change or finish before it.
        await acquireUserScopedLock(
            tx,
            USER_LOCK_NAMESPACES.suggestionShelf,
            userId,
        );
        const row = await tx.listenerSuggestion.findFirst({
            where: { id, userId },
            select: { artistMbid: true },
        });
        if (!row) return false;
        const { artistMbid } = row;
        await tx.listenerSuggestion.updateMany({
            where: {
                userId,
                OR: [{ id }, ...(artistMbid ? [{ artistMbid }] : [])],
            },
            data: { hiddenAt: hidden ? new Date() : null },
        });
        return true;
    });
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
    const shelf = await loadShelf(
        userId,
        suggestionDay(now),
        async () => profile,
    );
    const rows = await keepShowable(userId, shelf, MAX_SUGGESTIONS);
    return rows.map((row) => ({
        artistName: row.artistName,
        mbid: row.artistMbid,
    }));
}

/** Forget suggestions that no shelf held lately. Hidden artists stay. */
export async function pruneArtistSuggestions(now: Date): Promise<number> {
    const { count } = await prisma.listenerSuggestion.deleteMany({
        where: {
            hiddenAt: null,
            shelfDay: { lt: new Date(now.getTime() - RETENTION_DAYS * DAY_MS) },
        },
    });
    return count;
}
