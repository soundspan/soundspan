import type { Prisma } from "@prisma/client";
import type { UnifiedTrackResponse } from "./unifiedTrackResponse";

/** Relations that `normalizeLocalTrack` needs to describe a played track. */
export const HISTORY_TRACK_INCLUDE = {
    federationPeer: {
        select: { id: true, name: true, outboundStatus: true },
    },
    album: {
        include: { artist: { select: { id: true, name: true, mbid: true } } },
    },
} satisfies Prisma.TrackInclude;

/** Serializes a played track for history and statistics responses. */
export function toHistoryTrackShape(
    normalized: UnifiedTrackResponse,
    isRemoved = false,
) {
    const base = {
        id: normalized.id,
        title: normalized.title,
        displayTitle: normalized.displayTitle ?? null,
        duration: normalized.duration,
        trackNo: normalized.trackNo,
        source: normalized.source,
        provider: normalized.provider,
        filePath: normalized.filePath ?? null,
        artist: normalized.artist,
        album: {
            ...normalized.album,
            artist: normalized.artist,
        },
        ...(isRemoved
            ? {
                  playback: {
                      isPlayable: false,
                      reason: "track_removed" as const,
                      message:
                          "Playback is unavailable because this track was removed from the library.",
                  },
              }
            : {}),
    };

    if (normalized.source === "tidal") {
        return {
            ...base,
            streamSource: "tidal" as const,
            tidalTrackId: normalized.provider.tidalTrackId,
        };
    }
    if (normalized.source === "youtube") {
        return {
            ...base,
            streamSource: "youtube" as const,
            youtubeVideoId: normalized.provider.youtubeVideoId,
        };
    }
    if (normalized.source === "federated") {
        return { ...base, streamSource: "peer" as const };
    }
    return base;
}
