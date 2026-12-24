import { type ApiClientConstructor, type ApiData } from "./core";
import { isApiRecord } from "./responseFields";

function cachePathId(value: string): string {
    if (
        typeof value !== "string" ||
        !value.trim() ||
        value === "." ||
        value === ".." ||
        /[/\\]/.test(value)
    ) {
        throw new RangeError("Invalid podcast identifier");
    }
    return encodeURIComponent(value);
}

function readCacheStatus(value: unknown, episodeId: string) {
    if (!isApiRecord(value) || value.episodeId !== episodeId) {
        throw new Error("Invalid podcast cache status");
    }
    const { cached, downloading, downloadProgress } = value;
    if (
        typeof cached !== "boolean" ||
        typeof downloading !== "boolean" ||
        (downloadProgress !== null &&
            (typeof downloadProgress !== "number" ||
                !Number.isFinite(downloadProgress) ||
                downloadProgress < 0 ||
                downloadProgress > 100))
    ) {
        throw new Error("Invalid podcast cache status");
    }
    return { cached, downloading, downloadProgress };
}

/** Podcast summary returned by genre discovery. */
export interface PodcastDiscoveryItem {
    id: string;
    title: string;
    author?: string;
    coverUrl?: string;
    feedUrl?: string;
    trackCount?: number;
    itunesId?: number;
}

function previewId(value: object) {
    const id =
        "id" in value && value.id
            ? value.id
            : "itunesId" in value
              ? value.itunesId
              : undefined;
    // The preview route uses the numeric iTunes collection ID.
    if (
        (typeof id !== "string" && typeof id !== "number") ||
        !/^[1-9]\d*$/.test(String(id)) ||
        !Number.isSafeInteger(Number(id))
    ) {
        throw new Error("Invalid podcast genre page");
    }
    return String(id);
}

function optionalText(value: unknown) {
    return typeof value === "string" ? value : undefined;
}

function parseGenreResult(value: unknown): PodcastDiscoveryItem {
    if (
        !value ||
        typeof value !== "object" ||
        !("title" in value) ||
        typeof value.title !== "string" ||
        !value.title.trim()
    ) {
        throw new Error("Invalid podcast genre page");
    }
    const id = previewId(value);
    return {
        id,
        title: value.title,
        itunesId: Number(id),
        author: "author" in value ? optionalText(value.author) : undefined,
        coverUrl:
            "coverUrl" in value ? optionalText(value.coverUrl) : undefined,
        feedUrl: "feedUrl" in value ? optionalText(value.feedUrl) : undefined,
    };
}

function validateGenrePage(genre: number, limit: number, offset: number) {
    if (
        !Number.isSafeInteger(genre) ||
        genre < 1 ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 50 ||
        !Number.isSafeInteger(offset) ||
        offset < 0
    ) {
        throw new RangeError("Invalid podcast genre parameters");
    }
}

/** A podcast catalog listing shared by a federation peer. */
export interface PeerPodcastListing {
    id: string;
    peerId: string;
    remoteId: string;
    feedUrl: string;
    title: string;
    author: string | null;
    imageUrl: string | null;
    updatedAt: string;
    source: "federated";
    peer: { id: string; name: string; online: boolean };
    subscribed: boolean;
}

/** Add podcast-domain operations to an API client base class. */
export function WithPodcasts<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class PodcastsApi extends Base {
        // Podcasts
        async getPodcasts() {
            return this.request<ApiData[]>("/podcasts");
        }

        async getPeerPodcasts() {
            return this.request<PeerPodcastListing[]>("/podcasts/peers");
        }

        async getPodcast(id: string, signal?: AbortSignal) {
            return this.request<ApiData>(`/podcasts/${id}`, {
                silent404: true,
                signal,
            });
        }

        async previewPodcast(itunesId: string) {
            return this.request<ApiData>(`/podcasts/preview/${itunesId}`);
        }

        getPodcastEpisodeStreamUrl(
            podcastId: string,
            episodeId: string,
        ): string {
            const baseUrl = `${this.getBaseUrl()}/api/podcasts/${podcastId}/episodes/${episodeId}/stream`;
            // For audio element requests, cookies may not be sent cross-origin in development
            // Add token as query param for authentication (supported by requireAuthOrToken)
            const token = this.getCurrentToken();
            if (token) {
                return `${baseUrl}?token=${encodeURIComponent(token)}`;
            }
            return baseUrl;
        }

        /** Read the cache status for this episode until the player cancels the request. */
        async getPodcastEpisodeCacheStatus(
            podcastId: string,
            episodeId: string,
            signal?: AbortSignal,
        ) {
            const status = await this.request<unknown>(
                `/podcasts/${cachePathId(podcastId)}/episodes/${cachePathId(episodeId)}/cache-status`,
                { signal },
            );
            return readCacheStatus(status, episodeId);
        }

        async updatePodcastEpisodeProgress(
            podcastId: string,
            episodeId: string,
            currentTime: number,
            duration: number,
            isFinished: boolean = false,
            signal?: AbortSignal,
        ) {
            return this.request<ApiData>(
                `/podcasts/${podcastId}/episodes/${episodeId}/progress`,
                {
                    method: "POST",
                    signal,
                    body: JSON.stringify({ currentTime, duration, isFinished }),
                },
            );
        }

        // Alias for compatibility with AudioElement
        async updatePodcastProgress(
            podcastId: string,
            episodeId: string,
            currentTime: number,
            duration: number,
            isFinished: boolean = false,
            signal?: AbortSignal,
        ) {
            return this.updatePodcastEpisodeProgress(
                podcastId,
                episodeId,
                currentTime,
                duration,
                isFinished,
                signal,
            );
        }

        async deletePodcastEpisodeProgress(
            podcastId: string,
            episodeId: string,
        ) {
            return this.request<ApiData>(
                `/podcasts/${podcastId}/episodes/${episodeId}/progress`,
                {
                    method: "DELETE",
                },
            );
        }

        async getSimilarPodcasts(podcastId: string) {
            return this.request<ApiData[]>(`/podcasts/${podcastId}/similar`);
        }

        async getTopPodcasts(limit = 20, genreId?: number) {
            const params = new URLSearchParams({ limit: limit.toString() });
            if (genreId) params.append("genreId", genreId.toString());
            return this.request<ApiData[]>(
                `/podcasts/discover/top?${params.toString()}`,
            );
        }

        async getPodcastsByGenre(genreIds: number[]) {
            return this.request<Record<string, PodcastDiscoveryItem[]>>(
                `/podcasts/discover/genres?genres=${genreIds.join(",")}`,
            );
        }

        /** Load a bounded list of navigable iTunes previews for one genre. */
        async getPodcastsByGenrePaginated(
            genreId: number,
            limit = 20,
            offset = 0,
            signal?: AbortSignal,
        ): Promise<PodcastDiscoveryItem[]> {
            validateGenrePage(genreId, limit, offset);
            const page = await this.request<unknown>(
                `/podcasts/discover/genre/${genreId}?limit=${limit}&offset=${offset}`,
                { signal },
            );
            if (!Array.isArray(page) || page.length > limit) {
                throw new Error("Invalid podcast genre page");
            }
            return page.map(parseGenreResult);
        }

        async subscribePodcast(feedUrl: string, itunesId?: string) {
            return this.request<{ success: boolean; podcast?: ApiData }>(
                "/podcasts/subscribe",
                {
                    method: "POST",
                    body: JSON.stringify({ feedUrl, itunesId }),
                },
            );
        }

        async removePodcast(podcastId: string) {
            return this.request<{ success: boolean; message: string }>(
                `/podcasts/${podcastId}/unsubscribe`,
                {
                    method: "DELETE",
                },
            );
        }

        async refreshAllPodcasts() {
            return this.request<{
                success: boolean;
                total: number;
                totalNewEpisodes: number;
                failed: number;
                results: Array<{
                    podcastId: string;
                    success: boolean;
                    newEpisodesCount: number;
                    error?: string;
                }>;
            }>("/podcasts/refresh-all", { method: "POST" });
        }
    }
    return PodcastsApi;
}
