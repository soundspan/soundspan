import type { Prisma } from "@prisma/client";
import {
    HISTORY_TRACK_INCLUDE,
    toHistoryTrackShape,
} from "../playHistoryTrack";
import { parsePlayTrackKey, playTrackKey } from "../playTrackKey";
import {
    normalizeLocalTrack,
    normalizeTidalTrack,
    normalizeYtMusicTrack,
} from "../unifiedTrackResponse";

type TrackClient = Pick<
    Prisma.TransactionClient,
    "track" | "trackTidal" | "trackYtMusic"
>;

/** A track in the shape of `GET /api/plays`, plus the peer that shares it. */
export type StatisticsTrack = ReturnType<typeof toHistoryTrackShape> & {
    peer?: ReturnType<typeof normalizeLocalTrack>["peer"];
};

/** Loads the tracks behind a few track keys. Deleted tracks are left out. */
export async function loadTracksByKey(
    client: TrackClient,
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
        ...local.map((row): [string, StatisticsTrack] => {
            const track = normalizeLocalTrack(row);
            const shape = toHistoryTrackShape(track, row.removedAt !== null);
            const key = playTrackKey({ source: "local", trackId: row.id });
            return [key, track.peer ? { ...shape, peer: track.peer } : shape];
        }),
        ...tidal.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "tidal", tidalTrackId: row.tidalId }),
            toHistoryTrackShape(normalizeTidalTrack(row)),
        ]),
        ...youtube.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "youtube", youtubeVideoId: row.videoId }),
            toHistoryTrackShape(normalizeYtMusicTrack(row)),
        ]),
    ]);
}
