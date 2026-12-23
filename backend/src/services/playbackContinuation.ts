import { Prisma } from "@prisma/client";
import { prisma } from "../utils/db";
import { TRACK_VISIBLE_WHERE } from "../utils/librarySorting";
import { loadPlayablePeerIds } from "./playbackAvailability";
import {
    chooseContinuation,
    clampContinuationPosition,
    isCatalogTrack,
    resolveContinuationItem,
    type ContinuationItem,
    type ContinuationProviders,
    type SavedMusicQueue,
    type SavedTrack,
} from "./playbackContinuationPolicy";
import { loadRemoteLibraryAccess } from "./remoteLibrary/providers";
import type { UnifiedLocalTrackRecord } from "./unifiedTrackResponse";

/** Newest snapshots read when looking for a queue to continue. */
export const CONTINUE_ROW_LIMIT = 10;
/** Placeholder ids that several browsers can share. */
const SHARED_DEVICE_IDS = ["server", "unknown-device"];

/** Queue offered to the receiving device, without any device identity. */
export interface ContinuationSnapshot {
    lastPlayedAt: string;
    currentIndex: number;
    currentTime: number;
    isShuffle: boolean;
    shuffleOrder: number[] | null;
    items: ContinuationItem[];
}

/** Response of the read-only continue lookup. */
export type ContinuationResult =
    | { status: "available"; snapshot: ContinuationSnapshot }
    | { status: "stale" | "unsupported" | "none" };

const CONTINUE_TRACK_SELECT = {
    id: true,
    title: true,
    displayTitle: true,
    duration: true,
    trackNo: true,
    filePath: true,
    loudnessLufs: true,
    truePeakDb: true,
    origin: true,
    federationPeer: { select: { id: true, name: true, outboundStatus: true } },
    album: {
        select: {
            id: true,
            title: true,
            coverUrl: true,
            albumLoudnessLufs: true,
            albumTruePeakDb: true,
            artist: { select: { id: true, name: true } },
        },
    },
} satisfies Prisma.TrackSelect;

function loadRecentRows(userId: string, deviceId: string) {
    return prisma.playbackState.findMany({
        where: {
            userId,
            lastPlayedAt: { not: null },
            deviceId: { notIn: [deviceId, ...SHARED_DEVICE_IDS] },
            NOT: { deviceId: { startsWith: "legacy" } },
        },
        orderBy: { lastPlayedAt: "desc" },
        take: CONTINUE_ROW_LIMIT,
        select: {
            playbackType: true,
            trackId: true,
            queue: true,
            currentIndex: true,
            currentTime: true,
            isShuffle: true,
            shuffleOrder: true,
            isMixedQueue: true,
            lastPlayedAt: true,
        },
    });
}

async function loadCatalogTracks(
    tracks: readonly SavedTrack[],
): Promise<Map<string, UnifiedLocalTrackRecord>> {
    const ids = [
        ...new Set(tracks.filter(isCatalogTrack).map((track) => track.id)),
    ];
    if (ids.length === 0) return new Map();
    const rows = await prisma.track.findMany({
        where: { ...TRACK_VISIBLE_WHERE, id: { in: ids } },
        select: CONTINUE_TRACK_SELECT,
    });
    return new Map(rows.map((row) => [row.id, row]));
}

async function loadProviders(
    userId: string,
    tracks: readonly SavedTrack[],
): Promise<ContinuationProviders> {
    if (tracks.every(isCatalogTrack)) return { tidal: false, youtube: false };
    return (await loadRemoteLibraryAccess(userId)).providers;
}

async function loadPeers(
    tracks: readonly SavedTrack[],
): Promise<ReadonlySet<string>> {
    return tracks.some(isCatalogTrack) ? loadPlayablePeerIds() : new Set();
}

async function resolveSnapshot(
    userId: string,
    queue: SavedMusicQueue,
): Promise<ContinuationSnapshot> {
    const [catalog, providers, playablePeerIds] = await Promise.all([
        loadCatalogTracks(queue.tracks),
        loadProviders(userId, queue.tracks),
        loadPeers(queue.tracks),
    ]);
    const items = queue.tracks.map((track) =>
        resolveContinuationItem(track, catalog, providers, playablePeerIds),
    );
    return {
        lastPlayedAt: queue.lastPlayedAt.toISOString(),
        currentIndex: queue.currentIndex,
        currentTime: clampContinuationPosition(
            queue.currentTime,
            items[queue.currentIndex]?.track.duration ?? 0,
        ),
        isShuffle: queue.isShuffle,
        shuffleOrder: queue.shuffleOrder,
        items,
    };
}

/** Find the newest music queue this account played on another device. */
export async function findPlaybackContinuation(
    userId: string,
    deviceId: string,
    now: Date = new Date(),
): Promise<ContinuationResult> {
    const choice = chooseContinuation(
        await loadRecentRows(userId, deviceId),
        now,
    );
    if (choice.status !== "available") return choice;
    return {
        status: "available",
        snapshot: await resolveSnapshot(userId, choice.queue),
    };
}
