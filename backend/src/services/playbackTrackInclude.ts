import type { Prisma } from "@prisma/client";

/** Album with artist identity for mixes, offline albums and shared playlist rows. */
export const PLAYBACK_TRACK_INCLUDE = {
    album: {
        include: {
            artist: { select: { id: true, name: true, mbid: true } },
        },
    },
} as const satisfies Prisma.TrackInclude;
