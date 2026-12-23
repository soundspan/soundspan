import type { Prisma } from "@prisma/client";
import {
    isPeerTrackPlayable,
    PLAYBACK_BLOCK_MESSAGES,
    type PlaybackBlock,
} from "./playbackBlock";
import {
    normalizeLocalTrack,
    type UnifiedTrackResponse,
} from "./unifiedTrackResponse";

/** Relations that `normalizeLocalTrack` needs to describe a played track. */
export const HISTORY_TRACK_INCLUDE = {
    federationPeer: {
        select: { id: true, name: true, outboundStatus: true },
    },
    album: {
        include: { artist: { select: { id: true, name: true, mbid: true } } },
    },
} satisfies Prisma.TrackInclude;

type HistoryTrackRow = Prisma.TrackGetPayload<{
    include: typeof HISTORY_TRACK_INCLUDE;
}>;

function toStreamFields(normalized: UnifiedTrackResponse) {
    if (normalized.source === "tidal") {
        return {
            streamSource: "tidal" as const,
            tidalTrackId: normalized.provider.tidalTrackId,
        };
    }
    if (normalized.source === "youtube") {
        return {
            streamSource: "youtube" as const,
            youtubeVideoId: normalized.provider.youtubeVideoId,
        };
    }
    if (normalized.source === "federated") {
        return { streamSource: "peer" as const, peer: normalized.peer };
    }
    return {};
}

/** Serializes a played track for history and statistics responses. */
export function toHistoryTrackShape(
    normalized: UnifiedTrackResponse,
    block: PlaybackBlock | null = null,
) {
    return {
        id: normalized.id,
        title: normalized.title,
        displayTitle: normalized.displayTitle ?? null,
        duration: normalized.duration,
        trackNo: normalized.trackNo,
        source: normalized.source,
        provider: normalized.provider,
        filePath: normalized.filePath ?? null,
        artist: normalized.artist,
        album: { ...normalized.album, artist: normalized.artist },
        ...(block
            ? {
                  playback: {
                      isPlayable: false,
                      reason: block,
                      message: PLAYBACK_BLOCK_MESSAGES[block],
                  },
              }
            : {}),
        ...toStreamFields(normalized),
    };
}

/**
 * Serializes a library row. A peer's copy reports whether the peer can stream
 * it now, not only whether the peer is marked active.
 */
export function toHistoryLibraryTrack(
    row: HistoryTrackRow,
    playablePeerIds: ReadonlySet<string>,
) {
    const normalized = normalizeLocalTrack(row);
    const { peer } = normalized;
    if (!peer) {
        return toHistoryTrackShape(
            normalized,
            row.removedAt ? "track_removed" : null,
        );
    }
    const online = isPeerTrackPlayable(row, playablePeerIds);
    const offline = online ? null : "peer_offline";
    return toHistoryTrackShape(
        { ...normalized, peer: { ...peer, online } },
        row.removedAt ? "track_removed" : offline,
    );
}
