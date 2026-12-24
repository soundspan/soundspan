import { isVideoId } from "../providerIds";
import { readYouTubeQuality } from "./playbackQuality";
import { readYtMusicMixes } from "./providerBrowse";
import type { CanonicalMediaSearchResult } from "@soundspan/media-metadata-contract";
import { type ApiClientConstructor } from "./core";

/** Add YouTube Music-domain operations to an API client base class. */
export function WithYtMusic<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class YtMusicApi extends Base {
        /** Fetch personal mix previews until the listener leaves. */
        async getYtMusicMixes(signal?: AbortSignal) {
            const response = await this.request<unknown>(
                "/browse/ytmusic/mixes",
                { signal },
            );
            return readYtMusicMixes(response);
        }

        // ── YouTube Music ──────────────────────────────────────────────

        /** Read public playback availability and personal library connection state. */
        async getYtMusicStatus(signal?: AbortSignal): Promise<{
            enabled: boolean;
            available: boolean;
            authenticated: boolean;
            credentialsConfigured: boolean;
            oauthConfigured?: boolean;
        }> {
            return this.request("/ytmusic/status", { signal });
        }

        /** Request a Google device link and its exact display code. */
        async initiateYtMusicAuth(): Promise<{
            device_code: string;
            user_code: string;
            verification_url: string;
            expires_in: number;
            interval: number;
        }> {
            return this.post(`/ytmusic/auth/device-code`);
        }

        /** A pending slowdown increases every subsequent polling interval for this code. */
        async pollYtMusicAuth(deviceCode: string): Promise<{
            status: "pending" | "success" | "error";
            slowDown?: boolean;
            error?: string | null;
        }> {
            return this.post(`/ytmusic/auth/device-code/poll`, { deviceCode });
        }

        async saveYtMusicOAuthToken(
            oauthJson: string,
        ): Promise<{ success: boolean }> {
            return this.post(`/ytmusic/auth/save-token`, { oauthJson });
        }

        async clearYtMusicAuth(): Promise<{ success: boolean }> {
            return this.post(`/ytmusic/auth/clear`);
        }

        async searchYtMusic(
            query: string,
            filter?: "songs" | "albums" | "artists" | "videos",
        ): Promise<{
            query: string;
            filter: "songs" | "albums" | "artists" | "videos" | null;
            total: number;
            results: CanonicalMediaSearchResult[];
        }> {
            return this.post(`/ytmusic/search`, { query, filter });
        }

        async getYtMusicAlbum(browseId: string): Promise<any> {
            return this.request(`/ytmusic/album/${browseId}`);
        }

        async getYtMusicArtist(channelId: string): Promise<any> {
            return this.request(`/ytmusic/artist/${channelId}`);
        }

        async getYtMusicSong(videoId: string): Promise<any> {
            return this.request(`/ytmusic/song/${videoId}`);
        }

        async matchYtMusicTrack(
            artist: string,
            title: string,
            albumTitle?: string,
            duration?: number,
            isrc?: string,
        ): Promise<{
            match: { videoId: string; title: string; duration: number } | null;
        }> {
            return this.post(`/ytmusic/match`, {
                artist,
                title,
                albumTitle,
                duration,
                isrc,
            });
        }

        /**
         * Batch-match multiple tracks against YouTube Music in a single request.
         * Far faster than calling matchYtMusicTrack() N times because the
         * sidecar runs all searches concurrently via asyncio.gather.
         */
        async matchYtMusicBatch(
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
                videoId: string;
                title: string;
                artist?: string;
                album?: string;
                duration: number;
            } | null>;
        }> {
            return this.request("/ytmusic/match-batch", {
                method: "POST",
                body: JSON.stringify({ tracks }),
                signal,
            });
        }

        /**
         * Build a stream URL for YouTube Music playback.
         * Like getStreamUrl(), this returns a synchronous URL string
         * that the audio engine can load directly.
         */
        getYtMusicStreamUrl(
            videoId: string,
            quality?: string,
            usePublic?: boolean,
        ): string {
            const endpoint = usePublic ? "stream-public" : "stream";
            let url = `${this.getBaseUrl()}/api/ytmusic/${endpoint}/${videoId}`;
            const params = new URLSearchParams();
            if (quality) params.set("quality", quality);
            const token = this.getCurrentToken();
            if (token) params.set("token", token);
            const qs = params.toString();
            if (qs) url += `?${qs}`;
            return url;
        }

        /** Read quality from the selected playback route. Public playback is the default. */
        async getYtMusicStreamInfo(
            videoId: string,
            quality?: string,
            options?: { signal?: AbortSignal; usePublic?: boolean },
        ) {
            if (!isVideoId(videoId))
                throw new Error("Invalid video identifier");
            const endpoint =
                options?.usePublic === false
                    ? "stream-info"
                    : "stream-info-public";
            const suffix = quality
                ? "?" + new URLSearchParams({ quality })
                : "";
            const data = await this.request<unknown>(
                `/ytmusic/${endpoint}/${encodeURIComponent(videoId)}${suffix}`,
                { signal: options?.signal },
            );
            return readYouTubeQuality(data, videoId);
        }
    }
    return YtMusicApi;
}
