import type { Prisma } from "@prisma/client";
import {
    HISTORY_TRACK_INCLUDE,
    toHistoryLibraryTrack,
    toHistoryTrackShape,
} from "../playHistoryTrack";
import { providerBlock, type PlaybackAvailability } from "../playbackBlock";
import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";
import {
    normalizeTidalTrack,
    normalizeYtMusicTrack,
} from "../unifiedTrackResponse";

type TrackClient = Pick<
    Prisma.TransactionClient,
    "track" | "trackTidal" | "trackYtMusic"
>;

/** A track in the shape of `GET /api/plays`. */
export type StatisticsTrack = ReturnType<typeof toHistoryTrackShape>;

/** Loads the tracks behind a few track keys. Deleted tracks are left out. */
export async function loadTracksByKey(
    client: TrackClient,
    availability: PlaybackAvailability,
    keys: readonly string[],
): Promise<Map<string, StatisticsTrack>> {
    const wanted = keys.map(parsePlayTrackKey);
    const local = await client.track.findMany({
        where: {
            id: {
                in: wanted.flatMap((track) =>
                    track?.source === "local" ? [track.trackId] : [],
                ),
            },
        },
        include: HISTORY_TRACK_INCLUDE,
    });
    const tidal = await client.trackTidal.findMany({
        where: {
            tidalId: {
                in: wanted.flatMap((track) =>
                    track?.source === "tidal" ? [track.tidalTrackId] : [],
                ),
            },
        },
    });
    const youtube = await client.trackYtMusic.findMany({
        where: {
            videoId: {
                in: wanted.flatMap((track) =>
                    track?.source === "youtube" ? [track.youtubeVideoId] : [],
                ),
            },
        },
    });
    return new Map<string, StatisticsTrack>([
        ...local.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "local", trackId: row.id }),
            toHistoryLibraryTrack(row, availability.playablePeerIds),
        ]),
        ...tidal.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "tidal", tidalTrackId: row.tidalId }),
            toHistoryTrackShape(
                normalizeTidalTrack(row),
                providerBlock("tidal", availability),
            ),
        ]),
        ...youtube.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "youtube", youtubeVideoId: row.videoId }),
            toHistoryTrackShape(
                normalizeYtMusicTrack(row),
                providerBlock("youtube", availability),
            ),
        ]),
    ]);
}
