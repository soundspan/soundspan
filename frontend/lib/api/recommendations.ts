import type {
    MoodBucketMix,
    MoodBucketPreset,
    MoodMixParams,
    MoodPreset,
    MoodType,
    SavedMoodMixResponse,
} from "../api";
import type { Track } from "../audio-state-context";
import { type ApiClientConstructor, type ApiData } from "./core";

/** One artist outside the library, suggested to the listener. */
export interface SuggestedArtist {
    /** Suggestion id, not an artist id. */
    id: string;
    name: string;
    mbid: string | null;
    coverArt: string | null;
    /** True while the server has not looked for a picture yet. */
    coverPending: boolean;
    reason: "played" | "liked" | "picked" | "library";
    /** Artist behind the suggestion. */
    reasonArtist: string;
}

/** One recent or upcoming album, EP or single. */
export interface ReleaseItem {
    id: number | string;
    title: string;
    /** First credited artist. Downloads and requests use this name. */
    artistName: string;
    /** All credited artists as printed. */
    artistCredit: string;
    artistMbid?: string;
    /** MusicBrainz release group id. */
    albumMbid: string;
    /** Album, EP or Single, when the server knows it. */
    type: string | null;
    releaseDate: string;
    coverUrl: string | null;
    /** True while the server has not looked for a cover yet. */
    coverPending: boolean;
    status: "upcoming" | "released" | "available";
    inLibrary: boolean;
    canDownload: boolean;
}

/** New releases that fit the listener. */
export interface NewReleases {
    releases: ReleaseItem[];
    /** True while the server looks up an artist for the first time. */
    isPending: boolean;
}

/** Everything that Release Radar shows. */
export interface ReleaseRadar {
    upcoming: ReleaseItem[];
    recent: ReleaseItem[];
    /** True while the server looks up an artist for the first time. */
    isPending: boolean;
    monitoredArtistCount: number;
}

/** One song of the global chart. */
export interface TrendingSong {
    id: string;
    title: string;
    artist: string;
    album: string | null;
    durationSec: number | null;
    isrc: string | null;
    coverUrl: string | null;
    /** The copy in the library or on a linked server, ready to play. */
    libraryTrack: Track | null;
}

/** Days before and after today that Release Radar covers. */
const RADAR_DAYS = 90;

/** Add recommendation-domain operations to an API client base class. */
export function WithRecommendations<TBase extends ApiClientConstructor>(
    Base: TBase,
) {
    abstract class RecommendationsApi extends Base {
        // Recommendations
        async getRecommendationsForYou(limit = 10, signal?: AbortSignal) {
            return this.request<{ artists: SuggestedArtist[] }>(
                `/recommendations/for-you?limit=${limit}`,
                { signal },
            );
        }

        async getSuggestionImage(id: string, signal?: AbortSignal) {
            return this.request<{ coverArt: string | null }>(
                `/recommendations/for-you/${encodeURIComponent(id)}/image`,
                { signal },
            );
        }

        async hideSuggestion(id: string) {
            return this.request<void>(
                `/recommendations/for-you/${encodeURIComponent(id)}/hidden`,
                { method: "PUT" },
            );
        }

        async unhideSuggestion(id: string) {
            return this.request<void>(
                `/recommendations/for-you/${encodeURIComponent(id)}/hidden`,
                { method: "DELETE" },
            );
        }

        // New releases
        async getNewReleases(limit = 20, signal?: AbortSignal) {
            return this.request<NewReleases>(
                `/recommendations/releases?limit=${limit}`,
                { signal },
            );
        }

        async getTrendingSongs(limit = 20, signal?: AbortSignal) {
            return this.request<{ songs: TrendingSong[] }>(
                `/recommendations/trending?limit=${limit}`,
                { signal },
            );
        }

        async getReleaseRadar(signal?: AbortSignal) {
            return this.request<ReleaseRadar>(
                `/releases/radar?daysBack=${RADAR_DAYS}&daysAhead=${RADAR_DAYS}`,
                { signal, timeoutMs: 20_000 },
            );
        }

        async getReleaseCover(
            {
                albumMbid,
                artistName,
                title,
            }: Pick<ReleaseItem, "albumMbid" | "artistName" | "title">,
            signal?: AbortSignal,
        ) {
            const name = new URLSearchParams({ artist: artistName, title });
            return this.request<{ coverUrl: string | null }>(
                `/releases/${encodeURIComponent(albumMbid)}/cover?${name}`,
                { signal },
            );
        }

        async hideRelease(albumMbid: string) {
            return this.request<void>(
                `/releases/${encodeURIComponent(albumMbid)}/hidden`,
                { method: "PUT" },
            );
        }

        async unhideRelease(albumMbid: string) {
            return this.request<void>(
                `/releases/${encodeURIComponent(albumMbid)}/hidden`,
                { method: "DELETE" },
            );
        }

        async getSimilarArtists(seedArtistId: string, limit = 20) {
            return this.request<{ recommendations: ApiData[] }>(
                `/recommendations?seedArtistId=${seedArtistId}&limit=${limit}`,
            );
        }

        async getSimilarAlbums(seedAlbumId: string, limit = 20) {
            return this.request<{ recommendations: ApiData[] }>(
                `/recommendations/albums?seedAlbumId=${seedAlbumId}&limit=${limit}`,
            );
        }

        async getSimilarTracks(
            seedTrackId: string,
            limit = 20,
            artist?: string,
            title?: string,
        ) {
            const params = new URLSearchParams({
                seedTrackId,
                limit: String(limit),
            });
            if (artist) params.set("artist", artist);
            if (title) params.set("title", title);
            return this.request<{ recommendations: ApiData[] }>(
                `/recommendations/tracks?${params.toString()}`,
            );
        }

        // Programmatic Mixes
        async getMixes(signal?: AbortSignal) {
            return this.request<ApiData[]>("/mixes", { signal });
        }

        async getMix(id: string, signal?: AbortSignal) {
            return this.request<ApiData>(`/mixes/${id}`, { signal });
        }

        async refreshMixes() {
            return this.request<{ message: string; mixes: ApiData[] }>(
                "/mixes/refresh",
                {
                    method: "POST",
                },
            );
        }

        async saveMixAsPlaylist(mixId: string, customName?: string) {
            return this.request<{
                id: string;
                name: string;
                trackCount: number;
            }>(`/mixes/${mixId}/save`, {
                method: "POST",
                body: customName
                    ? JSON.stringify({ name: customName })
                    : undefined,
            });
        }

        // Mood on Demand (Legacy)
        async getMoodPresets() {
            return this.request<MoodPreset[]>("/mixes/mood/presets");
        }

        async generateMoodMix(params: MoodMixParams) {
            return this.request<ApiData>("/mixes/mood", {
                method: "POST",
                body: JSON.stringify(params),
            });
        }

        // New Mood Bucket System (simplified, pre-computed)
        async getMoodBucketPresets() {
            return this.request<MoodBucketPreset[]>(
                "/mixes/mood/buckets/presets",
            );
        }

        async getMoodBucketMix(mood: MoodType) {
            return this.request<MoodBucketMix>(`/mixes/mood/buckets/${mood}`);
        }

        async saveMoodBucketMix(mood: MoodType) {
            return this.request<SavedMoodMixResponse>(
                `/mixes/mood/buckets/${mood}/save`,
                { method: "POST" },
            );
        }

        async backfillMoodBuckets() {
            return this.request<{
                success: boolean;
                processed: number;
                assigned: number;
            }>("/mixes/mood/buckets/backfill", { method: "POST" });
        }
    }
    return RecommendationsApi;
}
