import type { PlaylistItem, Prisma } from "@prisma/client";
import { type Request, type Response } from "express";
import { prisma } from "../../utils/db";
import {
    PlaylistMutationLockNotFoundError,
    requirePlaylistMutationLock,
} from "../../services/playlistMutationLock";
import { standardPlaylistListWhere } from "../../services/radioPlaylistIdentity";
import { parseSubsonicId, toSubsonicId } from "../../utils/subsonicIds";
import {
    sendSubsonicError,
    sendSubsonicSuccess,
    SubsonicErrorCode,
} from "../../utils/subsonicResponse";
import {
    ensureLibraryTracksExist,
    formatSongForSubsonic,
    getQueryValues,
    getRequestContext,
    getRequiredQueryString,
    loadSongEnrichmentByTrackId,
    parseTrackIdsFromQueryValues,
    PLAYLIST_TRACK_WHERE,
    readablePlaylistWhere,
    SONG_LOUDNESS_ALBUM_SELECT,
    SONG_LOUDNESS_TRACK_SELECT,
} from "./shared";

type PlaylistMutationResult = "ok" | "trackNotFound";

const PLAYLIST_TRANSACTION_MAX_WAIT_MS = 2_000;
const PLAYLIST_TRANSACTION_TIMEOUT_MS = 15_000;

/**
 * The songs of a playlist that a Subsonic client can see, in client order.
 * `songIndexToRemove` is a position in this list, so every read and every
 * index lookup must use it. The order matches `reindexLockedPlaylistItems`.
 */
const CLIENT_PLAYLIST_ITEMS = {
    where: { track: PLAYLIST_TRACK_WHERE },
    orderBy: [{ sort: "asc" }, { id: "asc" }],
} satisfies Pick<Prisma.PlaylistItemFindManyArgs, "where" | "orderBy">;

async function getPlaylistDurations(
    playlists: Array<{ id: string; _count: { items: number } }>,
): Promise<Map<string, number>> {
    const nonEmptyIds = playlists
        .filter((playlist) => playlist._count.items > 0)
        .map((playlist) => playlist.id);
    if (nonEmptyIds.length === 0) {
        return new Map();
    }
    const rows = await prisma.playlistItem.findMany({
        where: {
            ...CLIENT_PLAYLIST_ITEMS.where,
            playlistId: { in: nonEmptyIds },
        },
        select: {
            playlistId: true,
            track: { select: { duration: true } },
        },
    });
    const durations = new Map<string, number>();
    for (const row of rows) {
        durations.set(
            row.playlistId,
            (durations.get(row.playlistId) ?? 0) + (row.track?.duration ?? 0),
        );
    }
    return durations;
}

async function getPlaylistCoverFlags(
    playlistIds: string[],
): Promise<Set<string>> {
    if (playlistIds.length === 0) {
        return new Set();
    }
    const rows = await prisma.playlistItem.findMany({
        where: {
            playlistId: { in: playlistIds },
            track: {
                ...PLAYLIST_TRACK_WHERE,
                album: {
                    AND: [
                        { coverUrl: { not: null } },
                        { coverUrl: { not: "" } },
                    ],
                },
            },
        },
        distinct: ["playlistId"],
        select: { playlistId: true },
    });
    return new Set(rows.map((row) => row.playlistId));
}

/**
 * Executes handleGetPlaylists.
 */
export async function handleGetPlaylists(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);

    try {
        const playlists = await prisma.playlist.findMany({
            where: standardPlaylistListWhere(req.user!.id),
            orderBy: {
                createdAt: "desc",
            },
            include: {
                user: { select: { username: true } },
                _count: {
                    select: {
                        items: { where: CLIENT_PLAYLIST_ITEMS.where },
                    },
                },
            },
        });
        const playlistIds = playlists.map((playlist) => playlist.id);
        const [durations, coverFlags] = await Promise.all([
            getPlaylistDurations(playlists),
            getPlaylistCoverFlags(playlistIds),
        ]);

        sendSubsonicSuccess(
            res,
            {
                playlists: {
                    playlist: playlists.map((playlist) => ({
                        id: toSubsonicId("playlist", playlist.id),
                        name: playlist.name,
                        songCount: playlist._count.items,
                        duration: durations.get(playlist.id) ?? 0,
                        public: playlist.isPublic,
                        owner: playlist.user.username,
                        created: playlist.createdAt.toISOString(),
                        changed: playlist.createdAt.toISOString(),
                        coverArt: coverFlags.has(playlist.id)
                            ? toSubsonicId("playlist", playlist.id)
                            : undefined,
                    })),
                },
            },
            format,
            callback,
        );
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to fetch playlists",
            format,
            callback,
        );
    }
}

/**
 * Executes handleGetPlaylist.
 */
export async function handleGetPlaylist(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const rawId = getRequiredQueryString(req, res, "id", format, callback);
    if (!rawId) {
        return;
    }

    let playlistId: string;
    try {
        playlistId = parseSubsonicId(rawId, "playlist").id;
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.NOT_FOUND,
            "Playlist not found",
            format,
            callback,
        );
        return;
    }

    try {
        const playlist = await prisma.playlist.findFirst({
            where: readablePlaylistWhere(playlistId, req.user!.id),
            include: {
                user: { select: { username: true } },
                items: {
                    ...CLIENT_PLAYLIST_ITEMS,
                    select: {
                        track: {
                            select: {
                                id: true,
                                title: true,
                                trackNo: true,
                                discNo: true,
                                duration: true,
                                fileSize: true,
                                mime: true,
                                filePath: true,
                                ...SONG_LOUDNESS_TRACK_SELECT,
                                album: {
                                    select: {
                                        id: true,
                                        title: true,
                                        year: true,
                                        coverUrl: true,
                                        location: true,
                                        genres: true,
                                        userGenres: true,
                                        ...SONG_LOUDNESS_ALBUM_SELECT,
                                        artist: {
                                            select: {
                                                id: true,
                                                name: true,
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });

        if (!playlist) {
            sendSubsonicError(
                res,
                SubsonicErrorCode.NOT_FOUND,
                "Playlist not found",
                format,
                callback,
            );
            return;
        }

        const libraryTracks = playlist.items.flatMap((item) =>
            item.track ? [item.track] : [],
        );
        const playedAtByTrackId = await loadSongEnrichmentByTrackId(
            req.user!.id,
            libraryTracks.map((track) => track.id),
        );
        const entries = libraryTracks.map((track) =>
            formatSongForSubsonic(track, playedAtByTrackId.get(track.id)),
        );
        const duration = libraryTracks.reduce(
            (sum, track) => sum + (track.duration ?? 0),
            0,
        );
        const hasCover = libraryTracks.some((track) =>
            Boolean(track.album.coverUrl),
        );

        sendSubsonicSuccess(
            res,
            {
                playlist: {
                    id: toSubsonicId("playlist", playlist.id),
                    name: playlist.name,
                    songCount: entries.length,
                    duration,
                    public: playlist.isPublic,
                    owner: playlist.user.username,
                    created: playlist.createdAt.toISOString(),
                    changed: playlist.createdAt.toISOString(),
                    coverArt: hasCover
                        ? toSubsonicId("playlist", playlist.id)
                        : undefined,
                    entry: entries,
                },
            },
            format,
            callback,
        );
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to fetch playlist",
            format,
            callback,
        );
    }
}

type PlacedPlaylistItem = Omit<Prisma.PlaylistItemCreateManyInput, "sort">;

/**
 * Orders the list that a client saved together with the items it cannot see.
 * A hidden item follows the nearest earlier song that the client kept, and
 * stays at the start without one. If the client kept no song, all hidden items
 * go to the end.
 */
function placeHiddenItems(
    playlistId: string,
    storedItems: PlaylistItem[],
    clientItemIds: ReadonlySet<string>,
    trackIds: string[],
): PlacedPlaylistItem[] {
    const savedTrackIds = new Set(trackIds);
    const withoutKeptSong: PlaylistItem[] = [];
    const afterKeptSong = new Map<string, PlaylistItem[]>();
    let followers = withoutKeptSong;
    for (const item of storedItems) {
        if (item.trackId !== null && savedTrackIds.has(item.trackId)) {
            followers = [];
            afterKeptSong.set(item.trackId, followers);
        } else if (!clientItemIds.has(item.id)) {
            followers.push(item);
        }
    }
    const savedList = trackIds.flatMap((trackId) => [
        { playlistId, trackId },
        ...(afterKeptSong.get(trackId) ?? []),
    ]);
    return afterKeptSong.size > 0
        ? [...withoutKeptSong, ...savedList]
        : [...savedList, ...withoutKeptSong];
}

/** Replaces the songs that a client can see and keeps the hidden items. */
async function replaceClientPlaylistItems(
    tx: Prisma.TransactionClient,
    playlistId: string,
    trackIds: string[],
): Promise<void> {
    const storedItems = await tx.playlistItem.findMany({
        where: { playlistId },
        orderBy: CLIENT_PLAYLIST_ITEMS.orderBy,
    });
    const clientItems = await tx.playlistItem.findMany({
        where: { ...CLIENT_PLAYLIST_ITEMS.where, playlistId },
        select: { id: true },
    });
    const placedItems = placeHiddenItems(
        playlistId,
        storedItems,
        new Set(clientItems.map((item) => item.id)),
        trackIds,
    );
    // Hidden items are written back with their own IDs, in one statement
    // instead of one position update per item.
    await tx.playlistItem.deleteMany({ where: { playlistId } });
    await tx.playlistItem.createMany({
        data: placedItems.map((item, sort) => ({ ...item, sort })),
    });
}

async function replaceLockedPlaylistItems(
    tx: Prisma.TransactionClient,
    playlistId: string,
    userId: string,
    name: string,
    trackIds: string[],
): Promise<void> {
    await requirePlaylistMutationLock(tx, playlistId, userId);
    if (name) {
        await tx.playlist.update({
            where: { id: playlistId },
            data: { name },
        });
    }
    if (trackIds.length > 0) {
        await replaceClientPlaylistItems(tx, playlistId, trackIds);
    }
}

function sendPlaylistMutationNotAuthorized(
    res: Response,
    format: ReturnType<typeof getRequestContext>["format"],
    callback: string | undefined,
): void {
    sendSubsonicError(
        res,
        SubsonicErrorCode.NOT_AUTHORIZED,
        "Not authorized to modify this playlist",
        format,
        callback,
    );
}

function sendPlaylistTrackNotFound(
    res: Response,
    format: ReturnType<typeof getRequestContext>["format"],
    callback: string | undefined,
): void {
    sendSubsonicError(
        res,
        SubsonicErrorCode.NOT_FOUND,
        "Song not found",
        format,
        callback,
    );
}

/**
 * Executes handleCreatePlaylist.
 */
export async function handleCreatePlaylist(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const rawPlaylistId =
        typeof req.query.playlistId === "string" ? req.query.playlistId : "";
    const rawName =
        typeof req.query.name === "string" ? req.query.name.trim() : "";
    const rawSongIds = getQueryValues(req.query.songId);

    if (!rawPlaylistId && !rawName) {
        sendSubsonicError(
            res,
            SubsonicErrorCode.MISSING_PARAMETER,
            "Required parameter 'name' or 'playlistId' is missing",
            format,
            callback,
        );
        return;
    }

    let trackIds: string[] = [];
    try {
        trackIds = parseTrackIdsFromQueryValues(rawSongIds);
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.NOT_FOUND,
            "Song not found",
            format,
            callback,
        );
        return;
    }

    try {
        const tracksExist = await ensureLibraryTracksExist(trackIds);
        if (!tracksExist) {
            sendPlaylistTrackNotFound(res, format, callback);
            return;
        }

        if (rawPlaylistId) {
            const playlistId = parseSubsonicId(rawPlaylistId, "playlist").id;
            await prisma.$transaction((tx) =>
                replaceLockedPlaylistItems(
                    tx,
                    playlistId,
                    req.user!.id,
                    rawName,
                    trackIds,
                ),
            );
            sendSubsonicSuccess(res, {}, format, callback);
            return;
        }

        const playlist = await prisma.playlist.create({
            data: {
                userId: req.user!.id,
                name: rawName,
            },
        });

        if (trackIds.length > 0) {
            await prisma.playlistItem.createMany({
                data: trackIds.map((trackId, index) => ({
                    playlistId: playlist.id,
                    trackId,
                    sort: index,
                })),
                skipDuplicates: true,
            });
        }

        sendSubsonicSuccess(res, {}, format, callback);
    } catch (error) {
        if (error instanceof PlaylistMutationLockNotFoundError) {
            sendPlaylistMutationNotAuthorized(res, format, callback);
            return;
        }
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to create/update playlist",
            format,
            callback,
        );
    }
}

/** Accepts whole numbers only: a partial match would remove another song. */
function parseRemovalIndexes(rawIndexes: string[]): number[] {
    return Array.from(
        new Set(rawIndexes.filter((value) => /^\d+$/.test(value)).map(Number)),
    );
}

async function removeLockedPlaylistIndexes(
    tx: Prisma.TransactionClient,
    playlistId: string,
    rawIndexes: string[],
): Promise<boolean> {
    if (rawIndexes.length === 0) return false;
    const clientItems = await tx.playlistItem.findMany({
        where: { ...CLIENT_PLAYLIST_ITEMS.where, playlistId },
        orderBy: CLIENT_PLAYLIST_ITEMS.orderBy,
        select: { id: true },
    });
    const itemIds = parseRemovalIndexes(rawIndexes)
        .filter((index) => index < clientItems.length)
        .map((index) => clientItems[index].id);
    if (itemIds.length === 0) return false;
    await tx.playlistItem.deleteMany({
        where: { id: { in: itemIds } },
    });
    return true;
}

async function appendLockedPlaylistTracks(
    tx: Prisma.TransactionClient,
    playlistId: string,
    trackIds: string[],
): Promise<boolean> {
    if (trackIds.length === 0) return false;
    const [existingItems, maximum] = await Promise.all([
        tx.playlistItem.findMany({
            where: { playlistId },
            select: { trackId: true },
        }),
        tx.playlistItem.aggregate({
            where: { playlistId },
            _max: { sort: true },
        }),
    ]);
    const existingTrackIds = new Set(existingItems.map((item) => item.trackId));
    const additions = trackIds.filter(
        (trackId) => !existingTrackIds.has(trackId),
    );
    if (additions.length === 0) return false;
    const startSort = (maximum._max.sort ?? -1) + 1;
    await tx.playlistItem.createMany({
        data: additions.map((trackId, index) => ({
            playlistId,
            trackId,
            sort: startSort + index,
        })),
        skipDuplicates: true,
    });
    return true;
}

async function reindexLockedPlaylistItems(
    tx: Prisma.TransactionClient,
    playlistId: string,
): Promise<void> {
    // One set-based statement over the complete item set: a partial
    // (capped) reindex could leave sort gaps on oversized playlists.
    await tx.$executeRaw`
        WITH ranked AS (
            SELECT
                item.id,
                (ROW_NUMBER() OVER (
                    ORDER BY item.sort ASC, item.id ASC
                ) - 1)::integer AS "nextSort"
            FROM "PlaylistItem" item
            WHERE item."playlistId" = ${playlistId}
        )
        UPDATE "PlaylistItem" item
        SET sort = ranked."nextSort"
        FROM ranked
        WHERE item.id = ranked.id
    `;
}

async function updateLockedPlaylist(
    tx: Prisma.TransactionClient,
    playlistId: string,
    userId: string,
    name: string,
    rawIndexes: string[],
    rawSongIdsToAdd: string[],
): Promise<PlaylistMutationResult> {
    await requirePlaylistMutationLock(tx, playlistId, userId);
    let trackIdsToAdd: string[];
    try {
        trackIdsToAdd = parseTrackIdsFromQueryValues(rawSongIdsToAdd);
    } catch {
        return "trackNotFound";
    }
    if (!(await ensureLibraryTracksExist(trackIdsToAdd, tx))) {
        return "trackNotFound";
    }
    if (name) {
        await tx.playlist.update({
            where: { id: playlistId },
            data: { name },
        });
    }
    const removedItems = await removeLockedPlaylistIndexes(
        tx,
        playlistId,
        rawIndexes,
    );
    const appendedItems = await appendLockedPlaylistTracks(
        tx,
        playlistId,
        trackIdsToAdd,
    );
    if (removedItems || appendedItems) {
        await reindexLockedPlaylistItems(tx, playlistId);
    }
    return "ok";
}

/**
 * Executes handleUpdatePlaylist.
 */
export async function handleUpdatePlaylist(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const rawPlaylistId = getRequiredQueryString(
        req,
        res,
        "playlistId",
        format,
        callback,
    );
    if (!rawPlaylistId) {
        return;
    }

    const rawName =
        typeof req.query.name === "string" ? req.query.name.trim() : "";
    const rawSongIdsToAdd = getQueryValues(req.query.songIdToAdd);
    const rawSongIndexesToRemove = getQueryValues(req.query.songIndexToRemove);

    let playlistId: string;
    try {
        playlistId = parseSubsonicId(rawPlaylistId, "playlist").id;
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.NOT_FOUND,
            "Playlist not found",
            format,
            callback,
        );
        return;
    }

    try {
        const result = await prisma.$transaction(
            (tx) =>
                updateLockedPlaylist(
                    tx,
                    playlistId,
                    req.user!.id,
                    rawName,
                    rawSongIndexesToRemove,
                    rawSongIdsToAdd,
                ),
            {
                maxWait: PLAYLIST_TRANSACTION_MAX_WAIT_MS,
                timeout: PLAYLIST_TRANSACTION_TIMEOUT_MS,
            },
        );
        if (result === "trackNotFound") {
            sendPlaylistTrackNotFound(res, format, callback);
            return;
        }
        sendSubsonicSuccess(res, {}, format, callback);
    } catch (error) {
        if (error instanceof PlaylistMutationLockNotFoundError) {
            sendPlaylistMutationNotAuthorized(res, format, callback);
            return;
        }
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to update playlist",
            format,
            callback,
        );
    }
}

/**
 * Executes handleDeletePlaylist.
 */
export async function handleDeletePlaylist(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const rawId = getRequiredQueryString(req, res, "id", format, callback);
    if (!rawId) {
        return;
    }

    let playlistId: string;
    try {
        playlistId = parseSubsonicId(rawId, "playlist").id;
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.NOT_FOUND,
            "Playlist not found",
            format,
            callback,
        );
        return;
    }

    try {
        const playlist = await prisma.playlist.findFirst({
            where: {
                id: playlistId,
                userId: req.user!.id,
            },
            select: {
                id: true,
            },
        });

        if (!playlist) {
            sendSubsonicError(
                res,
                SubsonicErrorCode.NOT_AUTHORIZED,
                "Not authorized to delete this playlist",
                format,
                callback,
            );
            return;
        }

        await prisma.playlist.delete({
            where: {
                id: playlistId,
            },
        });

        sendSubsonicSuccess(res, {}, format, callback);
    } catch {
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to delete playlist",
            format,
            callback,
        );
    }
}
