import {
    assessDataQuality,
    countPlayedLibraryRecordings,
    countSources,
    type PlayDataQuality,
    type UnidentifiedPlays,
} from "./listeningInsights";
import type { ListeningTrend } from "./listeningTrend";
import type { StatisticsTrack } from "./playableTracks";
import type {
    CopyPlays,
    PlaySource,
    RecordingCopy,
    UnplayableReason,
} from "./recordingCopy";
import {
    rankAlbums,
    rankArtists,
    type RankedAlbum,
    type RankedArtist,
    type RankedRecording,
} from "./recordingRanking";
import type { StatisticsPeriod, StatisticsRequest } from "./statisticsPeriod";

const TOP_COUNT = 10;
const DISCOVERY_COUNT = 5;

const UNPLAYABLE_MESSAGES: Record<UnplayableReason, string> = {
    track_removed:
        "Playback is unavailable because this track was removed from the library.",
    peer_offline:
        "Playback is unavailable while the server that shares this track is offline.",
    recording_deleted:
        "Playback is unavailable because this track no longer exists.",
};

/** One recording in a ranking. */
export interface StatisticsRecording {
    id: string;
    title: string | null;
    artistName: string | null;
    albumTitle: string | null;
    source: PlaySource;
    plays: number;
    lastPlayedAt: Date;
    playback: {
        isPlayable: boolean;
        reason: UnplayableReason | null;
        message: string | null;
    };
    /** Null when the recording has no stored track left. */
    track: StatisticsTrack | null;
}

type WithId<T extends { key: string }> = Omit<T, "key"> & { id: string };

/** Response of `GET /api/plays/statistics`. */
export interface ListeningStatistics {
    period: StatisticsPeriod & {
        kind: StatisticsRequest["period"];
        year: number | null;
        timezone: string;
    };
    /** Local day of the first play that is left, whatever the period. */
    history: { firstDay: string | null };
    totals: {
        plays: number;
        recordings: number;
        artists: number;
        albums: number;
        listeningDays: number;
    };
    trend: ListeningTrend;
    sources: Record<PlaySource, number>;
    top: {
        recordings: StatisticsRecording[];
        artists: WithId<RankedArtist>[];
        albums: WithId<RankedAlbum>[];
    };
    discoveries: { count: number; recordings: StatisticsRecording[] };
    coverage: { played: number; total: number };
    dataQuality: PlayDataQuality;
}

function toStatisticsRecording(
    { key, copy, plays, lastPlayedAt }: RankedRecording,
    tracks: ReadonlyMap<string, StatisticsTrack>,
): StatisticsRecording {
    const reason = copy.unplayableReason;
    return {
        id: key,
        title: copy.title,
        artistName: copy.artist?.name ?? null,
        albumTitle: copy.album?.title ?? null,
        source: copy.source,
        plays,
        lastPlayedAt,
        playback: {
            isPlayable: reason === null,
            reason,
            message: reason && UNPLAYABLE_MESSAGES[reason],
        },
        track: tracks.get(copy.key) ?? null,
    };
}

function withId<T extends { key: string }>({ key, ...rest }: T): WithId<T> {
    return { ...rest, id: key };
}

/** What a listener played, grouped into recordings. */
export interface Listening {
    copies: ReadonlyMap<string, RecordingCopy>;
    /** Plays of the whole remaining history. */
    allPlays: CopyPlays[];
    /** Plays of the period. */
    plays: CopyPlays[];
    unidentified: UnidentifiedPlays[];
    recordings: RankedRecording[];
    discoveries: RankedRecording[];
    firstPlayedAt: Date | null;
}

/** Picks the recordings that the response lists. */
export function selectListed({
    recordings,
    discoveries,
}: Pick<Listening, "recordings" | "discoveries">) {
    return {
        recordings: recordings.slice(0, TOP_COUNT),
        discoveries: discoveries.slice(0, DISCOVERY_COUNT),
    };
}

/** Assembles the response from loaded facts. */
export function toListeningStatistics(facts: {
    request: StatisticsRequest;
    period: StatisticsPeriod;
    firstDay: string | null;
    listening: Listening;
    tracks: ReadonlyMap<string, StatisticsTrack>;
    trend: ListeningTrend;
    totals: { plays: number; listeningDays: number };
    libraryRecordings: number;
}): ListeningStatistics {
    const { request, period, listening, tracks, trend, totals } = facts;
    const { copies, allPlays, plays, unidentified, recordings } = listening;
    const listed = selectListed(listening);
    const toRecording = (recording: RankedRecording) =>
        toStatisticsRecording(recording, tracks);
    const artists = rankArtists(recordings);
    const albums = rankAlbums(recordings);
    return {
        period: {
            kind: request.period,
            year: request.period === "year" ? request.year : null,
            timezone: request.timezone,
            ...period,
        },
        history: { firstDay: facts.firstDay },
        totals: {
            plays: totals.plays,
            recordings: recordings.length,
            artists: artists.length,
            albums: albums.length,
            listeningDays: totals.listeningDays,
        },
        trend,
        sources: countSources(copies, plays, unidentified),
        top: {
            recordings: listed.recordings.map(toRecording),
            artists: artists.slice(0, TOP_COUNT).map(withId),
            albums: albums.slice(0, TOP_COUNT).map(withId),
        },
        discoveries: {
            count: listening.discoveries.length,
            recordings: listed.discoveries.map(toRecording),
        },
        coverage: {
            played: countPlayedLibraryRecordings(copies, allPlays),
            total: facts.libraryRecordings,
        },
        dataQuality: assessDataQuality(copies, plays, unidentified),
    };
}
