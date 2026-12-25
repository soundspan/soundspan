import { isTidalId } from "../providerIds";
import { readTidalQuality } from "./playbackQuality";
import {
    readTidalShelves,
    readTidalGenres,
    readTidalMoods,
    readTidalMixes,
} from "./providerBrowse";
import { type ApiClientConstructor } from "./core";

/** Add TIDAL-domain operations to an API client base class. */
export function WithTidal<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class TidalApi extends Base {
        // ── TIDAL Streaming ────────────────────────────────────────────

        /** Read the signed-in listener's connection until the caller leaves. */
        async getTidalStreamingStatus(signal?: AbortSignal): Promise<{
            enabled: boolean;
            available: boolean;
            authenticated: boolean;
            credentialsConfigured: boolean;
            sharedAccount: boolean;
        }> {
            return this.request(`/tidal-streaming/status`, { signal });
        }

        /** Request a TIDAL device code for the signed-in listener. */
        async initiateTidalAuth(): Promise<{
            device_code: string;
            user_code: string;
            verification_uri: string;
            verification_uri_complete: string;
            expires_in: number;
            interval: number;
        }> {
            return this.post(`/tidal-streaming/auth/device-code`);
        }

        /** Poll for approval and observe any provider backoff instruction. */
        async pollTidalAuth(deviceCode: string): Promise<{
            status: "pending" | "success" | "error";
            slowDown?: boolean;
            username?: string;
            country_code?: string;
            error?: string;
        }> {
            return this.post(`/tidal-streaming/auth/device-code/poll`, {
                deviceCode,
            });
        }

        async clearTidalStreamingAuth(): Promise<{ success: boolean }> {
            return this.post(`/tidal-streaming/auth/clear`);
        }

        async searchTidalStreaming(query: string): Promise<{
            tracks: unknown[];
            albums: unknown[];
            artists: unknown[];
        }> {
            return this.post(`/tidal-streaming/search`, { query });
        }

        async matchTidalTrack(
            artist: string,
            title: string,
            albumTitle?: string,
            duration?: number,
            isrc?: string,
        ): Promise<{
            match: {
                id: number;
                title: string;
                artist: string;
                duration: number;
                isrc?: string;
            } | null;
        }> {
            return this.post(`/tidal-streaming/match`, {
                artist,
                title,
                albumTitle,
                duration,
                isrc,
            });
        }

        /**
         * Batch-match multiple tracks against TIDAL in a single request.
         * Used for gap-fill on album and artist pages.
         */
        async matchTidalBatch(
            tracks: Array<{
                artist: string;
                title: string;
                albumTitle?: string;
                duration?: number;
                isrc?: string;
            }>,
            signal?: AbortSignal,
        ): Promise<{
            matches: Array<{
                id: number;
                title: string;
                artist: string;
                duration: number;
                isrc?: string;
                version?: string;
                album?: string;
            } | null>;
        }> {
            return this.request("/tidal-streaming/match-batch", {
                method: "POST",
                body: JSON.stringify({ tracks }),
                signal,
            });
        }

        /**
         * Build a stream URL for TIDAL playback.
         * Returns a synchronous URL string that the audio engine can load.
         */
        getTidalStreamUrl(trackId: number, quality?: string): string {
            let url = `${this.getBaseUrl()}/api/tidal-streaming/stream/${trackId}`;
            const params = new URLSearchParams();
            if (quality) params.set("quality", quality);
            const token = this.getCurrentToken();
            if (token) params.set("token", token);
            const qs = params.toString();
            if (qs) url += `?${qs}`;
            return url;
        }

        /** Read the listener's TIDAL quality until the player leaves the track. */
        async getTidalStreamInfo(
            trackId: number,
            quality?: string,
            signal?: AbortSignal,
        ) {
            if (!isTidalId(trackId))
                throw new Error("Invalid TIDAL track identifier");
            const suffix = quality
                ? "?" + new URLSearchParams({ quality })
                : "";
            const data = await this.request<unknown>(
                `/tidal-streaming/stream-info/${trackId}${suffix}`,
                { signal },
            );
            return readTidalQuality(data, trackId);
        }

        // ── TIDAL Browse ──────────────────────────────────────────────

        getTidalBrowseImageUrl(externalUrl: string): string {
            const baseUrl = this.getBaseUrl();
            const token = this.getCurrentToken();
            const params = new URLSearchParams({ url: externalUrl });
            if (token) params.append("token", token);
            return `${baseUrl}/api/browse/tidal/image?${params.toString()}`;
        }

        /** Read home for the current TIDAL connection. */
        async getTidalHomeShelves(signal?: AbortSignal) {
            const response = await this.request<unknown>("/browse/tidal/home", {
                signal,
            });
            return readTidalShelves(response);
        }

        /** Read explore for the current TIDAL connection. */
        async getTidalExploreShelves(signal?: AbortSignal) {
            const response = await this.request<unknown>(
                "/browse/tidal/explore",
                { signal },
            );
            return readTidalShelves(response);
        }

        /** Read genres for the current TIDAL connection. */
        async getTidalGenres(signal?: AbortSignal) {
            const response = await this.request<unknown>(
                "/browse/tidal/genres",
                { signal },
            );
            return readTidalGenres(response);
        }

        /** Read moods for the current TIDAL connection. */
        async getTidalMoods(signal?: AbortSignal) {
            const response = await this.request<unknown>(
                "/browse/tidal/moods",
                { signal },
            );
            return readTidalMoods(response);
        }

        /** Read mixes for the current TIDAL connection. */
        async getTidalMixes(signal?: AbortSignal) {
            const response = await this.request<unknown>(
                "/browse/tidal/mixes",
                { signal },
            );
            return readTidalMixes(response);
        }

        async getTidalGenrePlaylists(path: string): Promise<{
            playlists: Array<{
                playlistId: string;
                title: string;
                thumbnailUrl: string | null;
                numTracks: number;
            }>;
        }> {
            return this.get(
                `/browse/tidal/genre-playlists?path=${encodeURIComponent(path)}`,
            );
        }

        async getTidalBrowsePlaylist(
            id: string,
            limit?: number,
        ): Promise<{
            id: string;
            title: string;
            trackCount: number;
            thumbnailUrl: string | null;
            tracks: Array<{
                trackId: number;
                title: string;
                artist: string;
                artists: string[];
                album: string;
                duration: number;
                isrc: string | null;
                thumbnailUrl: string | null;
            }>;
        }> {
            const params = new URLSearchParams();
            if (limit) params.set("limit", String(limit));
            const qs = params.toString();
            return this.get(
                `/browse/tidal/playlist/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`,
            );
        }

        async getTidalBrowseMix(id: string): Promise<{
            id: string;
            title: string;
            trackCount: number;
            thumbnailUrl: string | null;
            tracks: Array<{
                trackId: number;
                title: string;
                artist: string;
                artists: string[];
                album: string;
                duration: number;
                isrc: string | null;
                thumbnailUrl: string | null;
            }>;
        }> {
            return this.get(`/browse/tidal/mix/${encodeURIComponent(id)}`);
        }
    }
    return TidalApi;
}
