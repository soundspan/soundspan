import axios, { type AxiosRequestConfig, type AxiosResponse } from "axios";
import { logger } from "../utils/logger";
import { redisClient } from "../utils/redis";
import {
    normalizeForExactKey,
    normalizeForFuzzyMatch,
} from "../utils/artistNormalization";
import { rateLimiter } from "./rateLimiter";

/**
 * Deezer Service
 *
 * Fetches images, previews, and public playlist data from Deezer.
 * No authentication required - Deezer's API is completely public.
 */

const DEEZER_API = "https://api.deezer.com";
/** Deezer reports a used-up quota with this code in a normal reply. */
const QUOTA_ERROR_CODE = 4;

export interface DeezerTrack {
    deezerId: string;
    title: string;
    artist: string;
    artistId: string;
    album: string;
    albumId: string;
    durationMs: number;
    previewUrl: string | null;
    coverUrl: string | null;
}

export interface DeezerPlaylist {
    id: string;
    title: string;
    description: string | null;
    creator: string;
    imageUrl: string | null;
    trackCount: number;
    tracks: DeezerTrack[];
    isPublic: boolean;
}

/** Encode a part of an address, so it cannot select another endpoint. */
function toPathSegment(part: string): string {
    if (part === "" || part === "." || part === "..")
        throw new TypeError("Invalid part of a Deezer address");
    return encodeURIComponent(part);
}

class DeezerService {
    private readonly cachePrefix = "deezer:";
    private readonly cacheTTL = 86400; // 24 hours

    private get(
        url: string,
        config?: AxiosRequestConfig,
    ): Promise<AxiosResponse> {
        return rateLimiter.execute("deezer", async () => {
            const response = await axios.get(url, config);
            // The limiter backs off when it reads "rate limit".
            if (response?.data?.error?.code === QUOTA_ERROR_CODE)
                throw new Error("Deezer rate limit reached");
            return response;
        });
    }

    private buildAlbumTitleVariants(albumName: string): string[] {
        const variants = new Set<string>();
        const addVariant = (value: string) => {
            const trimmed = value.replace(/\s+/g, " ").trim();
            if (trimmed.length > 0) {
                variants.add(trimmed);
            }
        };

        const base = albumName.trim();
        addVariant(base);

        const withoutBracketedDescriptors = base.replace(
            /\s*[\(\[][^\)\]]*[\)\]]\s*/g,
            " ",
        );
        addVariant(withoutBracketedDescriptors);

        const withoutCommonDescriptors = withoutBracketedDescriptors.replace(
            /\b(deluxe|edition|version|remaster(?:ed)?|expanded|bonus tracks?)\b/gi,
            " ",
        );
        addVariant(withoutCommonDescriptors);

        return Array.from(variants);
    }

    private escapeDeezerQueryPhrase(value: string): string {
        return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    }

    private buildAlbumSearchQueries(
        artistName: string,
        albumName: string,
    ): string[] {
        const queries = new Set<string>();
        const titleVariants = this.buildAlbumTitleVariants(albumName);
        const escapedArtist = this.escapeDeezerQueryPhrase(artistName);

        for (const titleVariant of titleVariants) {
            const escapedTitle = this.escapeDeezerQueryPhrase(titleVariant);
            queries.add(`artist:"${escapedArtist}" album:"${escapedTitle}"`);
            queries.add(`${artistName} ${titleVariant}`.trim());
        }

        return Array.from(queries);
    }

    private scoreAlbumCandidate(
        album: any,
        normalizedArtistName: string,
        normalizedAlbumVariants: Set<string>,
    ): number {
        const normalizedCandidateArtist = normalizeForExactKey(
            String(album?.artist?.name || ""),
        );
        const normalizedCandidateTitle = normalizeForFuzzyMatch(
            String(album?.title || ""),
        );

        if (!normalizedCandidateArtist || !normalizedCandidateTitle) {
            return Number.NEGATIVE_INFINITY;
        }

        let score = 0;
        if (normalizedCandidateArtist === normalizedArtistName) {
            score += 100;
        } else if (
            normalizedArtistName.length > 0 &&
            (normalizedCandidateArtist.includes(normalizedArtistName) ||
                normalizedArtistName.includes(normalizedCandidateArtist))
        ) {
            score += 25;
        }

        if (normalizedAlbumVariants.has(normalizedCandidateTitle)) {
            score += 100;
        } else {
            for (const albumVariant of normalizedAlbumVariants) {
                if (
                    albumVariant.length > 0 &&
                    (normalizedCandidateTitle.includes(albumVariant) ||
                        albumVariant.includes(normalizedCandidateTitle))
                ) {
                    score += 40;
                    break;
                }
            }
        }

        return score;
    }

    /**
     * Get cached value from Redis
     */
    private async getCached(key: string): Promise<string | null> {
        try {
            return await redisClient.get(`${this.cachePrefix}${key}`);
        } catch {
            return null;
        }
    }

    /**
     * Set cached value in Redis
     */
    private async setCache(key: string, value: string): Promise<void> {
        try {
            await redisClient.setEx(
                `${this.cachePrefix}${key}`,
                this.cacheTTL,
                value,
            );
        } catch {
            // Ignore cache errors
        }
    }

    /**
     * Search for an artist and get their image URL
     */
    async getArtistImage(artistName: string): Promise<string | null> {
        const cacheKey = `artist:${artistName.toLowerCase()}`;
        const cached = await this.getCached(cacheKey);
        if (cached) return cached === "null" ? null : cached;

        try {
            const response = await this.get(`${DEEZER_API}/search/artist`, {
                params: { q: artistName, limit: 1 },
                timeout: 5000,
            });

            const artist = response.data?.data?.[0];
            const imageUrl =
                artist?.picture_xl ||
                artist?.picture_big ||
                artist?.picture_medium ||
                null;

            await this.setCache(cacheKey, imageUrl || "null");
            return imageUrl;
        } catch (error: any) {
            logger.error(
                `Deezer artist image error for ${artistName}:`,
                error.message,
            );
            return null;
        }
    }

    /**
     * Search for artist image, but only accept exact normalized name matches.
     * Prevents cross-matching similarly named artists.
     */
    async getArtistImageStrict(artistName: string): Promise<string | null> {
        const normalizedTarget = normalizeForExactKey(artistName);
        if (!normalizedTarget) {
            return null;
        }

        const cacheKey = `artist-strict:${normalizedTarget}`;
        const cached = await this.getCached(cacheKey);
        if (cached) return cached === "null" ? null : cached;

        try {
            const response = await this.get(`${DEEZER_API}/search/artist`, {
                params: { q: artistName, limit: 5 },
                timeout: 5000,
            });

            const artists = response.data?.data || [];
            const exactMatch = artists.find(
                (artist: any) =>
                    normalizeForExactKey(artist?.name || "") ===
                    normalizedTarget,
            );

            const imageUrl =
                exactMatch?.picture_xl ||
                exactMatch?.picture_big ||
                exactMatch?.picture_medium ||
                null;

            await this.setCache(cacheKey, imageUrl || "null");
            return imageUrl;
        } catch (error: any) {
            logger.error(
                `Deezer strict artist image error for ${artistName}:`,
                error.message,
            );
            return null;
        }
    }

    /**
     * Search for an album and get its cover art URL
     */
    async getAlbumCover(
        artistName: string,
        albumName: string,
    ): Promise<string | null> {
        const cacheKey = `album:${artistName.toLowerCase()}:${albumName.toLowerCase()}`;
        const cached = await this.getCached(cacheKey);
        if (cached) return cached === "null" ? null : cached;

        try {
            const normalizedArtistName = normalizeForExactKey(artistName);
            const normalizedAlbumVariants = new Set(
                this.buildAlbumTitleVariants(albumName)
                    .map(normalizeForFuzzyMatch)
                    .filter((variant) => variant.length > 0),
            );

            const searchQueries = this.buildAlbumSearchQueries(
                artistName,
                albumName,
            );
            let bestMatch: any = null;
            let bestMatchScore = Number.NEGATIVE_INFINITY;
            let lastError: Error | null = null;

            for (const query of searchQueries) {
                try {
                    const response = await this.get(
                        `${DEEZER_API}/search/album`,
                        {
                            params: { q: query, limit: 10 },
                            timeout: 5000,
                        },
                    );

                    const albums = response.data?.data || [];
                    for (const album of albums) {
                        const score = this.scoreAlbumCandidate(
                            album,
                            normalizedArtistName,
                            normalizedAlbumVariants,
                        );
                        if (score > bestMatchScore) {
                            bestMatchScore = score;
                            bestMatch = album;
                        }
                    }

                    // Exact artist + normalized title match found.
                    if (bestMatchScore >= 200) {
                        break;
                    }
                } catch (error: any) {
                    lastError =
                        error instanceof Error
                            ? error
                            : new Error(String(error));
                }
            }

            if (!bestMatch && lastError) {
                logger.error(
                    `Deezer album cover error for ${artistName} - ${albumName}:`,
                    lastError.message,
                );
            }

            const coverUrl =
                bestMatch?.cover_xl ||
                bestMatch?.cover_big ||
                bestMatch?.cover_medium ||
                null;

            await this.setCache(cacheKey, coverUrl || "null");
            return coverUrl;
        } catch (error: any) {
            logger.error(
                `Deezer album cover error for ${artistName} - ${albumName}:`,
                error.message,
            );
            return null;
        }
    }

    /**
     * Get a preview URL for a track
     */
    async getTrackPreview(
        artistName: string,
        trackName: string,
    ): Promise<string | null> {
        const cacheKey = `preview:${artistName.toLowerCase()}:${trackName.toLowerCase()}`;
        const cached = await this.getCached(cacheKey);
        if (cached) return cached === "null" ? null : cached;

        try {
            const response = await this.get(`${DEEZER_API}/search/track`, {
                params: {
                    q: `artist:"${artistName}" track:"${trackName}"`,
                    limit: 1,
                },
                timeout: 5000,
            });

            const track = response.data?.data?.[0];
            const previewUrl = track?.preview || null;

            await this.setCache(cacheKey, previewUrl || "null");
            return previewUrl;
        } catch (error: any) {
            logger.error(
                `Deezer track preview error for ${artistName} - ${trackName}:`,
                error.message,
            );
            return null;
        }
    }

    /**
     * Get album info for a track by searching Deezer
     * Used as fallback when Spotify doesn't provide album data
     */
    async getTrackAlbum(
        artistName: string,
        trackName: string,
    ): Promise<{ albumName: string; albumId: string } | null> {
        const cacheKey = `track-album:${artistName.toLowerCase()}:${trackName.toLowerCase()}`;
        const cached = await this.getCached(cacheKey);
        if (cached) {
            if (cached === "null") return null;
            try {
                return JSON.parse(cached);
            } catch {
                return null;
            }
        }

        try {
            // Clean track name - remove featuring/with suffixes for better matching
            const cleanTrackName = trackName
                .replace(
                    /\s*[\(\[](?:feat\.?|ft\.?|with|featuring)[^\)\]]*[\)\]]/gi,
                    "",
                )
                .replace(/\s*(?:feat\.?|ft\.?|featuring)\s+.*/gi, "")
                .trim();

            // Use simple space-separated search - more reliable than structured queries
            const query = `${artistName} ${cleanTrackName}`;

            const response = await this.get(`${DEEZER_API}/search/track`, {
                params: { q: query, limit: 5 },
                timeout: 5000,
            });

            // Find best match - prefer exact artist match
            const tracks = response.data?.data || [];
            const artistLower = artistName.toLowerCase();

            // First try exact artist match
            let match = tracks.find(
                (t: any) => t.artist?.name?.toLowerCase() === artistLower,
            );

            // Fall back to first result if no exact match
            if (!match && tracks.length > 0) {
                match = tracks[0];
            }

            if (match?.album?.title) {
                const result = {
                    albumName: match.album.title,
                    albumId: String(match.album.id || ""),
                };
                await this.setCache(cacheKey, JSON.stringify(result));
                return result;
            }

            await this.setCache(cacheKey, "null");
            return null;
        } catch (error: any) {
            logger.debug(
                `Deezer track album lookup error for ${artistName} - ${trackName}:`,
                error.message,
            );
            return null;
        }
    }

    /**
     * Parse a Deezer URL and extract the type and ID
     */
    parseUrl(
        url: string,
    ): { type: "playlist" | "album" | "track"; id: string } | null {
        const playlistMatch = url.match(
            /deezer\.com\/(?:[a-z]{2}\/)?playlist\/(\d+)/,
        );
        if (playlistMatch) {
            return { type: "playlist", id: playlistMatch[1] };
        }

        const albumMatch = url.match(
            /deezer\.com\/(?:[a-z]{2}\/)?album\/(\d+)/,
        );
        if (albumMatch) {
            return { type: "album", id: albumMatch[1] };
        }

        const trackMatch = url.match(
            /deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/,
        );
        if (trackMatch) {
            return { type: "track", id: trackMatch[1] };
        }

        return null;
    }

    /**
     * Fetch a playlist by ID
     */
    async getPlaylist(playlistId: string): Promise<DeezerPlaylist | null> {
        try {
            logger.debug(`Deezer: Fetching playlist ${playlistId}...`);

            const response = await this.get(
                `${DEEZER_API}/playlist/${toPathSegment(playlistId)}`,
                {
                    timeout: 15000,
                },
            );

            const data = response.data;
            if (data.error) {
                logger.error("Deezer API error:", data.error);
                return null;
            }

            const tracks: DeezerTrack[] = (data.tracks?.data || []).map(
                (track: any) => ({
                    deezerId: String(track.id),
                    title: track.title || "Unknown",
                    artist: track.artist?.name || "Unknown Artist",
                    artistId: String(track.artist?.id || ""),
                    album: track.album?.title || "Unknown Album",
                    albumId: String(track.album?.id || ""),
                    durationMs: (track.duration || 0) * 1000,
                    previewUrl: track.preview || null,
                    coverUrl:
                        track.album?.cover_medium || track.album?.cover || null,
                }),
            );

            logger.debug(
                `Deezer: Fetched playlist "${data.title}" with ${tracks.length} tracks`,
            );

            return {
                id: String(data.id),
                title: data.title || "Unknown Playlist",
                description: data.description || null,
                creator: data.creator?.name || "Unknown",
                imageUrl: data.picture_medium || data.picture || null,
                trackCount: data.nb_tracks || tracks.length,
                tracks,
                isPublic: data.public ?? true,
            };
        } catch (error: any) {
            logger.error("Deezer playlist fetch error:", error.message);
            return null;
        }
    }

    /**
     * Read one list of the catalog. `path` holds the parts of the address, such
     * as `["artist", id, "related"]`. A reply without rows is a failure, because
     * an empty result still names an empty list.
     */
    async readList(
        path: readonly string[],
        params: Record<string, string | number>,
    ): Promise<unknown[]> {
        const route = path.map((part) => toPathSegment(part)).join("/");
        const { data: reply } = await this.get(`${DEEZER_API}/${route}`, {
            params,
            timeout: 5000,
        });
        if (!Array.isArray(reply?.data))
            throw new Error("Deezer returned no result list");
        return reply.data;
    }

    /** Read one page of a Deezer catalog search. */
    async searchCatalog(
        kind: "track" | "artist" | "album",
        query: string,
        page: { limit: number; index: number },
    ): Promise<unknown[]> {
        return this.readList(["search", kind], { q: query, ...page });
    }
}

export const deezerService = new DeezerService();
