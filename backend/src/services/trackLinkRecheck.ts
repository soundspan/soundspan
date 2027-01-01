/**
 * Releases stored links between songs of different artists. Walks the links
 * that soundspan made by itself, one bounded window per run, and starts again
 * at the end. It removes a wrong key from a link and never deletes a row.
 */
import { Prisma } from "@prisma/client";
import { config } from "../config";
import {
    canBeSameArtist,
    hasSameIsrc,
    namesNobody,
    type SongCredit,
} from "../utils/artistCredit";
import { yieldToEventLoop } from "../utils/async";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { hasErrorCode, prismaErrorSummary } from "../utils/prismaErrors";

const log = logger.child("TrackLinkRecheck");

const PAGE_SIZE = 500;
/** Links from a person, an ISRC or a linked server are not checked. */
const AUTOMATIC_SOURCES = ["gap-fill", "import-match"];

const songSelect = {
    title: true,
    artist: true,
    duration: true,
} satisfies Prisma.TrackYtMusicSelect;

const linkSelect = {
    id: true,
    trackId: true,
    trackTidalId: true,
    trackYtMusicId: true,
    track: {
        select: {
            title: true,
            duration: true,
            isrc: true,
            album: {
                select: {
                    artist: { select: { name: true } },
                },
            },
        },
    },
    trackTidal: { select: { ...songSelect, isrc: true } },
    trackYtMusic: { select: songSelect },
} satisfies Prisma.TrackMappingSelect;

type LinkRow = Prisma.TrackMappingGetPayload<{ select: typeof linkSelect }>;
type LinkKeys = Pick<LinkRow, "trackId" | "trackTidalId" | "trackYtMusicId">;
type Outcome = "kept" | "released" | "retired" | "failed";

/** What one run did, and where the next one starts. */
export interface LinkRecheckResult {
    checked: number;
    /** Links that lost a song of another artist. */
    released: number;
    /** Wrong links whose remaining songs another link already joins. */
    retired: number;
    failed: number;
    /** Id of the last checked link, or null at the end of the table. */
    nextCursor: string | null;
}

/** Cancellation and limits of one run. */
export interface LinkRecheckOptions {
    startAfter?: string;
    maxRows?: number;
    signal?: AbortSignal;
}

function toCredit(
    song: { title: string; artist: string; duration: number } & {
        isrc?: string | null;
    },
): SongCredit {
    return { ...song, titles: [song.title] };
}

/** The names that the matchers read, so that both always agree. */
function toLibraryCredit(track: NonNullable<LinkRow["track"]>): SongCredit {
    return {
        artist: track.album.artist.name,
        titles: [track.title],
        duration: track.duration,
        isrc: track.isrc,
    };
}

/**
 * The provider songs that differ from the library song. A collective library
 * artist fits everyone, so the provider songs then also have to fit each other.
 */
function findMisfits(
    library: SongCredit,
    tidal: SongCredit | null,
    youtube: SongCredit | null,
): { tidal: boolean; youtube: boolean } {
    const misfits = {
        tidal: !tidal || !canBeSameArtist(library, tidal),
        youtube: !youtube || !canBeSameArtist(library, youtube),
    };
    const isConflict =
        tidal &&
        youtube &&
        namesNobody(library) &&
        !canBeSameArtist(tidal, youtube);
    if (!isConflict) return misfits;
    const isTidalSure = hasSameIsrc(library, tidal);
    return { tidal: !isTidalSure, youtube: isTidalSure };
}

/**
 * The songs of a link that can stay together. The library song stays with each
 * provider song that fits it. If none fits, it is released and the provider
 * songs stay. A TIDAL song was found for the YouTube song, so it is the one
 * that leaves when only these two differ.
 */
function keepFittingSongs(row: LinkRow): LinkKeys {
    const { trackId, trackTidalId, trackYtMusicId } = row;
    const tidal = row.trackTidal && toCredit(row.trackTidal);
    const youtube = row.trackYtMusic && toCredit(row.trackYtMusic);
    if (row.track) {
        const library = toLibraryCredit(row.track);
        const misfits = findMisfits(library, tidal, youtube);
        if (!misfits.tidal || !misfits.youtube) {
            return {
                trackId,
                trackTidalId: misfits.tidal ? null : trackTidalId,
                trackYtMusicId: misfits.youtube ? null : trackYtMusicId,
            };
        }
    }
    const isPair = !tidal || !youtube || canBeSameArtist(tidal, youtube);
    return {
        trackId: null,
        trackTidalId: isPair ? trackTidalId : null,
        trackYtMusicId,
    };
}

function isUnchanged(row: LinkRow, keys: LinkKeys): boolean {
    return (
        row.trackId === keys.trackId &&
        row.trackTidalId === keys.trackTidalId &&
        row.trackYtMusicId === keys.trackYtMusicId
    );
}

/**
 * Matches the row only while nobody has changed or confirmed the link, or
 * corrected the names that the decision used.
 */
function unchangedWhere(row: LinkRow): Prisma.TrackMappingWhereInput {
    return {
        id: row.id,
        stale: false,
        source: { in: AUTOMATIC_SOURCES },
        trackId: row.trackId,
        trackTidalId: row.trackTidalId,
        trackYtMusicId: row.trackYtMusicId,
        ...(row.track && {
            track: {
                ...row.track,
                album: { artist: row.track.album.artist },
            },
        }),
        ...(row.trackTidal && { trackTidal: row.trackTidal }),
        ...(row.trackYtMusic && { trackYtMusic: row.trackYtMusic }),
    };
}

type Change = Prisma.TrackMappingUncheckedUpdateManyInput;

/** Whether another active link already has this provider song. */
async function isLinkedElsewhere(
    tx: Prisma.TransactionClient,
    row: LinkRow,
    song: Partial<LinkKeys>,
): Promise<boolean> {
    const other = await tx.trackMapping.findFirst({
        where: { ...song, stale: false, id: { not: row.id } },
        select: { id: true },
    });
    return other !== null;
}

/**
 * The provider songs that leave the row. Each needs a row of its own, or it
 * counts as unused. A song with another link gets none, because a row without
 * a library song could hide that link.
 */
async function songsWithoutLink(
    tx: Prisma.TransactionClient,
    row: LinkRow,
    keys: LinkKeys,
): Promise<Partial<LinkKeys>[]> {
    const { trackTidalId, trackYtMusicId } = row;
    const leaving = [
        ...(trackTidalId && !keys.trackTidalId ? [{ trackTidalId }] : []),
        ...(trackYtMusicId && !keys.trackYtMusicId ? [{ trackYtMusicId }] : []),
    ];
    const unlinked: Partial<LinkKeys>[] = [];
    for (const song of leaving) {
        if (!(await isLinkedElsewhere(tx, row, song))) unlinked.push(song);
    }
    return unlinked;
}

/** Whether the row would keep one provider song alone that has another link. */
async function isLeftover(
    tx: Prisma.TransactionClient,
    row: LinkRow,
    { trackId, trackTidalId, trackYtMusicId }: LinkKeys,
): Promise<boolean> {
    if (trackId || (trackTidalId && trackYtMusicId)) return false;
    const song = trackTidalId ? { trackTidalId } : { trackYtMusicId };
    return isLinkedElsewhere(tx, row, song);
}

/** Change the row and add the own rows, or change nothing. */
async function changeRow(
    tx: Prisma.TransactionClient,
    row: LinkRow,
    keys: LinkKeys,
    data: Change,
): Promise<boolean> {
    const { count } = await tx.trackMapping.updateMany({
        where: unchangedWhere(row),
        data,
    });
    if (count === 0) return false;
    const songs = await songsWithoutLink(tx, row, keys);
    await tx.trackMapping.createMany({
        data: songs.map((song) => ({
            ...song,
            confidence: 1,
            source: "gap-fill",
        })),
        skipDuplicates: true,
    });
    return true;
}

function retireRow(
    tx: Prisma.TransactionClient,
    row: LinkRow,
    keys: LinkKeys,
): Promise<boolean> {
    return changeRow(tx, row, keys, { stale: true, staleAt: new Date() });
}

async function storeKeys(row: LinkRow, keys: LinkKeys): Promise<Outcome> {
    try {
        return await prisma.$transaction(async (tx) => {
            if (await isLeftover(tx, row, keys))
                return (await retireRow(tx, row, keys)) ? "retired" : "kept";
            const isChanged = await changeRow(tx, row, keys, { ...keys });
            return isChanged ? "released" : "kept";
        });
    } catch (error) {
        if (!hasErrorCode(error, "P2002")) throw error;
        // Another active link already has exactly the remaining songs.
        const isRetired = await prisma.$transaction((tx) =>
            retireRow(tx, row, keys),
        );
        return isRetired ? "retired" : "kept";
    }
}

async function recheckLink(row: LinkRow): Promise<Outcome> {
    const keys = keepFittingSongs(row);
    if (isUnchanged(row, keys)) return "kept";
    try {
        return await storeKeys(row, keys);
    } catch (error) {
        // One bad row must not keep the later ones from being checked.
        log.warn(
            "A wrong song link could not be released",
            prismaErrorSummary(error),
        );
        return "failed";
    }
}

/** Automatic links that join at least two songs, in id order. */
function loadPage(after: string | null, take: number): Promise<LinkRow[]> {
    const hasTrack = { trackId: { not: null } };
    const hasTidal = { trackTidalId: { not: null } };
    const hasYoutube = { trackYtMusicId: { not: null } };
    return prisma.trackMapping.findMany({
        where: {
            stale: false,
            source: { in: AUTOMATIC_SOURCES },
            OR: [
                { ...hasTrack, ...hasTidal },
                { ...hasTrack, ...hasYoutube },
                { ...hasTidal, ...hasYoutube },
            ],
            ...(after ? { id: { gt: after } } : {}),
        },
        select: linkSelect,
        orderBy: { id: "asc" },
        take,
    });
}

/**
 * Check one window of links and release the wrong ones. Every release is
 * complete on its own, so a cancelled run loses only its position. At the
 * deadline the run ends after the current database call, and the next one
 * continues there.
 *
 * @throws The abort reason when the caller cancels.
 */
export async function recheckTrackLinks(
    options: LinkRecheckOptions = {},
): Promise<LinkRecheckResult> {
    const limit = config.workers.trackReconciliationMaxRows;
    const maxRows = Math.min(options.maxRows ?? limit, limit);
    const deadline = Date.now() + config.workers.trackReconciliationTimeoutMs;
    const counts = { kept: 0, released: 0, retired: 0, failed: 0 };
    let checked = 0;
    let cursor = options.startAfter ?? null;
    let isAtEnd = false;

    while (checked < maxRows && !isAtEnd) {
        options.signal?.throwIfAborted();
        const take = Math.min(PAGE_SIZE, maxRows - checked);
        const page = await loadPage(cursor, take);
        let isLate = false;
        for (const row of page) {
            options.signal?.throwIfAborted();
            counts[await recheckLink(row)] += 1;
            checked += 1;
            cursor = row.id;
            // After the row, so that every run makes progress.
            isLate = Date.now() >= deadline;
            if (isLate) break;
        }
        if (isLate) break;
        isAtEnd = page.length < take;
        await yieldToEventLoop();
    }

    const { released, retired, failed } = counts;
    if (released + retired + failed > 0) {
        log.info(
            `Checked ${checked} song links: released ${released}, retired ${retired}, failed ${failed}`,
        );
    }
    const nextCursor = isAtEnd ? null : cursor;
    return { checked, released, retired, failed, nextCursor };
}
