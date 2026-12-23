import { parseContinueLookup } from "../audio/continueResponse";
import type { AddToPlaylistRef } from "../trackRef";
import { type ApiClientConstructor, type ApiData } from "./core";
import type {
    FederatedTrackPeer,
    UnifiedTrackSource,
} from "@soundspan/media-metadata-contract";

/** Most plays that `GET /api/plays` returns. */
export const MAX_RECENT_PLAYS = 200;

/** A played track, as history and statistics responses describe it. */
export interface PlayedTrack {
    id: string;
    title: string;
    displayTitle?: string | null;
    duration: number;
    filePath?: string | null;
    source?: UnifiedTrackSource;
    peer?: FederatedTrackPeer;
    provider?: { tidalTrackId: number | null; youtubeVideoId: string | null };
    streamSource?: "peer" | "tidal" | "youtube";
    tidalTrackId?: number | null;
    youtubeVideoId?: string | null;
    artist?: { id?: string | null; name?: string; mbid?: string };
    album?: {
        id?: string | null;
        title?: string;
        coverArt?: string | null;
        artist?: { id?: string | null; name?: string; mbid?: string };
    };
    /** Present when the track cannot be played. */
    playback?: { isPlayable: boolean; reason: string; message: string };
}

/** One play in the listener's history. */
export interface PlayHistoryEntry {
    id: string;
    playedAt: string;
    track: PlayedTrack;
}

export type RollingStatisticsPeriod = "30d" | "90d" | "365d" | "all";

/** The span that statistics cover. A year stands for its calendar year. */
export type StatisticsPeriodQuery =
    { period: RollingStatisticsPeriod } | { period: "year"; year: number };

export type PlaySource = "local" | "peer" | "tidal" | "youtube" | "unknown";

export interface StatisticsRecording {
    id: string;
    title: string | null;
    artistName: string | null;
    albumTitle: string | null;
    source: PlaySource;
    plays: number;
    lastPlayedAt: string;
    playback: {
        isPlayable: boolean;
        reason: string | null;
        message: string | null;
    };
    track: PlayedTrack | null;
}

/** Private statistics of the signed-in listener. They count plays, not time. */
export interface ListeningStatistics {
    period: {
        kind: RollingStatisticsPeriod | "year";
        year: number | null;
        timezone: string;
        start: string | null;
        end: string | null;
        firstDay: string | null;
        lastDay: string | null;
    };
    history: { firstDay: string | null };
    totals: {
        plays: number;
        recordings: number;
        artists: number;
        albums: number;
        listeningDays: number;
    };
    trend: {
        unit: "day" | "month";
        buckets: Array<{ label: string; plays: number }>;
    };
    sources: Record<PlaySource, number>;
    top: {
        recordings: StatisticsRecording[];
        artists: Array<{
            id: string;
            name: string;
            artistId: string | null;
            plays: number;
        }>;
        albums: Array<{
            id: string;
            title: string;
            artistName: string;
            albumId: string | null;
            coverArt: string | null;
            plays: number;
        }>;
    };
    discoveries: { count: number; recordings: StatisticsRecording[] };
    coverage: { played: number; total: number };
    dataQuality: {
        playsWithoutRecording: number;
        playsNamedBySnapshot: number;
    };
}

/** Add play-history operations to an API client base class. */
export function WithPlays<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class PlaysApi extends Base {
        /** Log a play once per playId. Repeats return the same play. */
        async logPlay(
            play: AddToPlaylistRef & {
                playId: string;
                playedAt?: string;
                completed?: boolean;
            },
        ) {
            return this.request<ApiData>("/plays", {
                method: "POST",
                body: JSON.stringify(play),
            });
        }

        /** Mark a logged play as a finished listen. Safe to repeat. */
        async completePlay(playId: string) {
            return this.request<ApiData>(`/plays/${playId}/complete`, {
                method: "POST",
            });
        }

        async getRecentPlays(limit = 50, signal?: AbortSignal) {
            return this.request<PlayHistoryEntry[]>(`/plays?limit=${limit}`, {
                signal,
            });
        }

        /** Count the listener's plays between local midnights of a time zone. */
        async getListeningStatistics(
            query: StatisticsPeriodQuery,
            timezone: string,
            signal?: AbortSignal,
        ) {
            const params = new URLSearchParams({
                period: query.period,
                timezone,
            });
            if (query.period === "year") params.set("year", `${query.year}`);
            return this.request<ListeningStatistics>(
                `/plays/statistics?${params.toString()}`,
                { signal },
            );
        }

        async getPlayHistorySummary() {
            return this.request<{
                allTime: number;
                last7Days: number;
                last30Days: number;
                last365Days: number;
            }>("/plays/summary");
        }

        async clearPlayHistory(range: "7d" | "30d" | "365d" | "all") {
            return this.request<{
                success: boolean;
                range: "7d" | "30d" | "365d" | "all";
                deletedCount: number;
            }>(`/plays/history?range=${range}`, {
                method: "DELETE",
            });
        }

        // Each device keeps its own playback state.
        async getPlaybackState() {
            return this.request<ApiData>("/playback-state", {
                headers: {
                    "X-Playback-Device-Id": this.getPlaybackDeviceId(),
                },
            });
        }

        /** Find a recent music queue from another device without changing either one. */
        async getPlaybackContinuation(signal?: AbortSignal) {
            return parseContinueLookup(
                await this.request<unknown>("/playback-state/continue", {
                    headers: {
                        "X-Playback-Device-Id": this.getPlaybackDeviceId(),
                    },
                    signal,
                }),
            );
        }

        async savePlaybackState(state: {
            playbackType: string;
            trackId?: string;
            audiobookId?: string;
            podcastId?: string;
            queue?: ApiData[];
            currentIndex?: number;
            isShuffle?: boolean;
            isPlaying?: boolean;
            currentTime?: number;
            shuffleOrder?: number[];
            listenTogether?: boolean;
            lastHeardAgoSeconds?: number;
            mixedQueue?: boolean;
        }) {
            return this.request<ApiData>("/playback-state", {
                method: "POST",
                headers: {
                    "X-Playback-Device-Id": this.getPlaybackDeviceId(),
                },
                body: JSON.stringify(state),
            });
        }

        async clearPlaybackState() {
            return this.request<void>("/playback-state", {
                method: "DELETE",
                headers: {
                    "X-Playback-Device-Id": this.getPlaybackDeviceId(),
                },
            });
        }
    }
    return PlaysApi;
}
