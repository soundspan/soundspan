import type { Prisma } from "@prisma/client";
import type { SongSaveProvider } from "../../metrics/songSaveMetrics";
import { prisma } from "../../utils/db";
import type { SongTarget } from "../songDownload/songKey";
import type { ProviderSong } from "./libraryPresence";
import { toTidalSong, toYoutubeSong } from "./providerSong";

const PLAY_SELECT = {
    userId: true,
    source: true,
    trackTidal: {
        include: {
            albumEntity: { select: { rgMbid: true, matchedRgMbid: true } },
        },
    },
    trackYtMusic: {
        include: {
            albumEntity: { select: { rgMbid: true, matchedRgMbid: true } },
        },
    },
} satisfies Prisma.PlaySelect;

/** One finished provider play, ready for the save decision. */
export interface FinishedPlay {
    userId: string;
    provider: SongSaveProvider;
    /** Null when the provider's track row is gone or has no real names. */
    track: {
        target: SongTarget;
        song: ProviderSong;
        /** Release groups that the song's album is known under. */
        rgMbids: string[];
    } | null;
}

type AlbumIds = { rgMbid: string; matchedRgMbid: string | null } | null;

function releaseGroups(album: AlbumIds): string[] {
    return [album?.rgMbid, album?.matchedRgMbid].filter(
        (rgMbid): rgMbid is string => Boolean(rgMbid),
    );
}

type PlayRow = Prisma.PlayGetPayload<{ select: typeof PLAY_SELECT }>;

function readTidalTrack({ trackTidal }: PlayRow): FinishedPlay["track"] {
    const song = trackTidal && toTidalSong(trackTidal);
    return song
        ? {
              target: { provider: "tidal", trackId: trackTidal.tidalId },
              song,
              rgMbids: releaseGroups(trackTidal.albumEntity),
          }
        : null;
}

function readYoutubeTrack({ trackYtMusic }: PlayRow): FinishedPlay["track"] {
    const song = trackYtMusic && toYoutubeSong(trackYtMusic);
    return song
        ? {
              target: { provider: "youtube", videoId: trackYtMusic.videoId },
              song,
              rgMbids: releaseGroups(trackYtMusic.albumEntity),
          }
        : null;
}

/** Load a finished play. Null when it is gone or came from the library. */
export async function loadFinishedPlay(
    playId: string,
): Promise<FinishedPlay | null> {
    const play = await prisma.play.findUnique({
        where: { id: playId, completedAt: { not: null } },
        select: PLAY_SELECT,
    });
    if (play?.source === "TIDAL")
        return {
            userId: play.userId,
            provider: "tidal",
            track: readTidalTrack(play),
        };
    if (play?.source === "YOUTUBE_MUSIC")
        return {
            userId: play.userId,
            provider: "youtube",
            track: readYoutubeTrack(play),
        };
    return null;
}
