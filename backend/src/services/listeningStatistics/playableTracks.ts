import type { Prisma, TrackTidal, TrackYtMusic } from "@prisma/client";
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

type LibraryRow = Prisma.TrackGetPayload<{
    include: typeof HISTORY_TRACK_INCLUDE;
}>;

/** Splits track keys into the ids of their source tables. */
export function splitTrackKeys(keys: readonly string[]) {
    const wanted = keys.map(parsePlayTrackKey);
    return {
        trackIds: wanted.flatMap((track) =>
            track?.source === "local" ? [track.trackId] : [],
        ),
        tidalTrackIds: wanted.flatMap((track) =>
            track?.source === "tidal" ? [track.tidalTrackId] : [],
        ),
        youtubeVideoIds: wanted.flatMap((track) =>
            track?.source === "youtube" ? [track.youtubeVideoId] : [],
        ),
    };
}

/** Serializes loaded rows by track key, with what this listener can stream. */
export function toTracksByKey(
    rows: {
        local: readonly LibraryRow[];
        tidal: readonly TrackTidal[];
        youtube: readonly TrackYtMusic[];
    },
    availability: PlaybackAvailability,
): Map<string, StatisticsTrack> {
    const tidalBlock = providerBlock("tidal", availability);
    const youtubeBlock = providerBlock("youtube", availability);
    return new Map<string, StatisticsTrack>([
        ...rows.local.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "local", trackId: row.id }),
            toHistoryLibraryTrack(row, availability.playablePeerIds),
        ]),
        ...rows.tidal.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "tidal", tidalTrackId: row.tidalId }),
            toHistoryTrackShape(normalizeTidalTrack(row), tidalBlock),
        ]),
        ...rows.youtube.map((row): [string, StatisticsTrack] => [
            playTrackKey({ source: "youtube", youtubeVideoId: row.videoId }),
            toHistoryTrackShape(normalizeYtMusicTrack(row), youtubeBlock),
        ]),
    ]);
}

/** Loads the tracks behind a few track keys. Deleted tracks are left out. */
export async function loadTracksByKey(
    client: TrackClient,
    availability: PlaybackAvailability,
    keys: readonly string[],
): Promise<Map<string, StatisticsTrack>> {
    const { trackIds, tidalTrackIds, youtubeVideoIds } = splitTrackKeys(keys);
    const local = await client.track.findMany({
        where: { id: { in: trackIds } },
        include: HISTORY_TRACK_INCLUDE,
    });
    const tidal = await client.trackTidal.findMany({
        where: { tidalId: { in: tidalTrackIds } },
    });
    const youtube = await client.trackYtMusic.findMany({
        where: { videoId: { in: youtubeVideoIds } },
    });
    return toTracksByKey({ local, tidal, youtube }, availability);
}
