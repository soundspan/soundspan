import axios, { AxiosInstance } from "axios";
import { logger } from "../utils/logger";
import * as fuzz from "fuzzball";
import { config } from "../config";
import { redisClient } from "../utils/redis";
import { getSystemSettings } from "../utils/systemSettings";
import { fanartService } from "./fanart";
import { deezerService } from "./deezer";
import { rateLimiter } from "./rateLimiter";
import { normalizeToArray } from "../utils/normalize";
import { withinBudget } from "../utils/withTimeout";
import { stripAlbumEdition } from "../utils/artistNormalization";
import { LASTFM_API_URL } from "./lastfmApi";
import {
    LastFmAccess,
    LastFmAccessError,
    lastFmErrorCode,
} from "./lastfmAccess";

interface SimilarArtist {
    name: string;
    mbid?: string;
    match: number; // 0-1 similarity score
    url: string;
}

const CORRECTION_CACHE_READ_MS = 500;

/** Whether Last.fm answered that it does not know the artist, album or song. */
function isUnknownToLastFm(error: unknown): boolean {
    const response = (error as { response?: { status?: number } } | null)
        ?.response;
    return response?.status === 404 || lastFmErrorCode(error) === 6;
}

class LastFmService {
    private client: AxiosInstance;
    private readonly envApiKey: string;
    private apiKey: string;
    private initialized = false;
    private readonly access = new LastFmAccess();

    constructor() {
        this.envApiKey = config.lastfm.apiKey;
        this.apiKey = this.envApiKey;
        this.client = axios.create({
            baseURL: LASTFM_API_URL,
            timeout: 10000,
        });
    }

    private async ensureInitialized() {
        if (this.initialized) return;

        // Priority: 1) User settings from DB, 2) env var, 3) disabled
        this.apiKey = config.secretsDbOnly ? "" : this.envApiKey;
        try {
            const { getSystemSettings } =
                await import("../utils/systemSettings");
            const settings = await getSystemSettings();
            if (settings?.lastfmApiKey) {
                this.apiKey = settings.lastfmApiKey;
                logger.debug("Last.fm configured from user settings");
            } else if (this.apiKey) {
                logger.debug("Last.fm configured from env");
            } else if (config.secretsDbOnly) {
                logger.warn(
                    "SECRETS_DB_ONLY: Last.fm key unavailable in system settings (no .env fallback)",
                );
            }
        } catch (err) {
            // DB not ready yet, use env key when provided
            if (config.secretsDbOnly) {
                logger.warn(
                    "SECRETS_DB_ONLY: system settings unreadable; Last.fm key unavailable (no .env fallback)",
                );
            } else if (this.apiKey) {
                logger.debug("Last.fm configured from env");
            }
        }

        if (!this.apiKey && !config.secretsDbOnly) {
            logger.warn("Last.fm API key not available");
        }

        this.initialized = true;
    }

    /**
     * Refresh the API key from current settings
     * Called when system settings are updated to pick up new key
     */
    async refreshApiKey(): Promise<void> {
        this.initialized = false;
        await this.ensureInitialized();
        logger.debug("Last.fm API key refreshed from settings");
    }

    private async request<T = any>(params: Record<string, any>) {
        await this.ensureInitialized();
        const apiKey = this.apiKey;
        const check = () => this.access.requireAllowed(apiKey);
        check();
        return this.send<T>(apiKey, params, check);
    }

    /** `check` runs again when the request leaves the queue. */
    private async send<T = any>(
        apiKey: string,
        params: Record<string, any>,
        check: () => void = () => {},
    ) {
        const reply = await rateLimiter
            .execute("lastfm", async () => {
                check();
                return this.client.get<T>("/", {
                    params: { ...params, api_key: apiKey },
                });
            })
            .catch((error: unknown) => {
                this.access.checkRefusal(apiKey, error);
                throw error;
            });
        // Last.fm also reports some failures in a normal reply.
        this.access.checkRefusal(apiKey, reply.data);
        return reply.data;
    }

    /** Whether Last.fm data can be asked for. False without a key that may read it. */
    async hasReadAccess(): Promise<boolean> {
        await this.ensureInitialized();
        return this.access.isAllowed(this.apiKey);
    }

    /**
     * Ask Last.fm now whether the key may read data, also after a refusal.
     * Another process can have saved a new key, so it reads the settings anew.
     */
    async verifyReadAccess(): Promise<boolean> {
        await getSystemSettings(true);
        await this.refreshApiKey();
        const apiKey = this.apiKey;
        if (!apiKey) return false;
        try {
            const data = await this.send(apiKey, {
                method: "chart.getTopArtists",
                format: "json",
                limit: 1,
            });
            if (!data?.artists) return false;
            this.access.forgetRefusal(apiKey);
            return true;
        } catch (error) {
            this.logReadFailure("Last.fm access check failed", error);
            return false;
        }
    }

    /** Use a key again at once, because a test showed that it can read data. */
    forgetRefusal(apiKey: string): void {
        this.access.forgetRefusal(apiKey);
    }

    /** A key that may not read data fails every call, so it is reported once. */
    private logReadFailure(message: string, error: unknown): void {
        if (error instanceof LastFmAccessError) logger.debug(message);
        else logger.error(message, error);
    }

    /** Read similar artists. An empty list also stands for a failed lookup. */
    async getSimilarArtists(
        artistMbid: string,
        artistName: string,
        limit = 30,
    ): Promise<SimilarArtist[]> {
        try {
            return await this.lookUpSimilarArtists(
                artistMbid,
                artistName,
                limit,
            );
        } catch (error) {
            this.logReadFailure(`Last.fm error for ${artistName}:`, error);
            return [];
        }
    }

    /** Look up similar artists. Request failures propagate. */
    async lookUpSimilarArtists(
        artistMbid: string,
        artistName: string,
        limit = 30,
    ): Promise<SimilarArtist[]> {
        const mbid = (artistMbid || "").trim();
        const byName = () =>
            this.loadSimilarArtists(
                `lastfm:similar:name:${this.normalizeName(artistName)}:limit:${limit}`,
                { artist: artistName, limit },
            ).catch((error: unknown) => {
                if (isUnknownToLastFm(error)) return [];
                throw error;
            });
        // Many tracks in local libraries do not include artist MBIDs.
        if (!mbid && this.normalizeName(artistName)) return byName();
        try {
            return await this.loadSimilarArtists(
                `lastfm:similar:mbid:${mbid}:limit:${limit}`,
                { mbid, limit },
            );
        } catch (error) {
            if (!isUnknownToLastFm(error)) throw error;
            logger.debug(
                `Artist MBID not found on Last.fm, trying name search: ${artistName}`,
            );
            return byName();
        }
    }

    private async loadSimilarArtists(
        cacheKey: string,
        params: Record<string, unknown>,
    ): Promise<SimilarArtist[]> {
        try {
            const cached = JSON.parse(
                (await redisClient.get(cacheKey)) ?? "[]",
            );
            // An empty list is worth a new call. It can stem from a failure.
            if (cached.length > 0) return cached;
        } catch (err) {
            logger.warn("Redis get error:", err);
        }
        const data = await this.request({
            method: "artist.getSimilar",
            format: "json",
            ...params,
        });
        if (!data?.similarartists?.artist)
            throw Object.assign(new Error("Last.fm sent no similar artists"), {
                error: lastFmErrorCode(data),
            });
        const results = normalizeToArray(data.similarartists.artist).map(
            (artist: any) => ({
                name: artist.name,
                mbid: artist.mbid || undefined,
                match: parseFloat(artist.match) || 0,
                url: artist.url,
            }),
        );
        // Cache for 7 days
        try {
            await redisClient.setEx(cacheKey, 604800, JSON.stringify(results));
        } catch (err) {
            logger.warn("Redis set error:", err);
        }
        return results;
    }

    async getAlbumInfo(artistName: string, albumName: string) {
        const cacheKey = `lastfm:album:${artistName}:${albumName}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        // Helper to normalize and cache album response
        const normalizeAndCache = async (album: any, key: string) => {
            if (!album) return null;
            const normalized = {
                ...album,
                image: normalizeToArray(album.image),
                tags: album.tags
                    ? {
                          ...album.tags,
                          tag: normalizeToArray(album.tags.tag),
                      }
                    : album.tags,
                tracks: album.tracks
                    ? {
                          ...album.tracks,
                          track: normalizeToArray(album.tracks.track),
                      }
                    : album.tracks,
            };
            try {
                await redisClient.setEx(
                    key,
                    2592000,
                    JSON.stringify(normalized),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }
            return normalized;
        };

        try {
            // Try original album name first
            const data = await this.request({
                method: "album.getInfo",
                artist: artistName,
                album: albumName,
                api_key: this.apiKey,
                format: "json",
            });

            if (data.album) {
                return normalizeAndCache(data.album, cacheKey);
            }
        } catch (error: unknown) {
            // Only try stripped version for "not found" errors
            const isNotFoundError =
                error instanceof Error &&
                "response" in error &&
                (error as any).response?.data?.error === 6;

            if (isNotFoundError) {
                const strippedAlbum = stripAlbumEdition(albumName);
                if (strippedAlbum !== albumName && strippedAlbum.length > 2) {
                    logger.debug(
                        `Last.fm: Album "${albumName}" not found, trying "${strippedAlbum}"`,
                    );
                    try {
                        const fallbackData = await this.request({
                            method: "album.getInfo",
                            artist: artistName,
                            album: strippedAlbum,
                            api_key: this.apiKey,
                            format: "json",
                        });

                        if (fallbackData.album) {
                            return normalizeAndCache(
                                fallbackData.album,
                                cacheKey,
                            );
                        }
                    } catch (fallbackError: unknown) {
                        logger.debug(
                            `Last.fm: Fallback album "${strippedAlbum}" also not found`,
                        );
                    }
                }
            } else {
                const errorMsg = toErrorMessage(error);
                if (!(error instanceof LastFmAccessError))
                    logger.error(
                        `Last.fm album info error for ${albumName}: ${errorMsg}`,
                    );
            }
            return null;
        }

        return null;
    }

    async getTopAlbumsByTag(tag: string, limit = 20) {
        const cacheKey = `lastfm:tag:albums:${tag}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const data = await this.request({
                method: "tag.getTopAlbums",
                tag,
                api_key: this.apiKey,
                format: "json",
                limit,
            });

            const albums = data.albums?.album || [];

            // Cache for 7 days
            try {
                await redisClient.setEx(
                    cacheKey,
                    604800,
                    JSON.stringify(albums),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }

            return albums;
        } catch (error) {
            this.logReadFailure(`Last.fm tag albums error for ${tag}:`, error);
            return [];
        }
    }

    async getSimilarTracks(artistName: string, trackName: string, limit = 20) {
        const cacheKey = `lastfm:similar:track:${artistName}:${trackName}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const data = await this.request({
                method: "track.getSimilar",
                artist: artistName,
                track: trackName,
                api_key: this.apiKey,
                format: "json",
                limit,
            });

            const tracks = data.similartracks?.track || [];

            // Cache for 7 days
            try {
                await redisClient.setEx(
                    cacheKey,
                    604800,
                    JSON.stringify(tracks),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }

            return tracks;
        } catch (error) {
            this.logReadFailure(
                `Last.fm similar tracks error for ${trackName}:`,
                error,
            );
            return [];
        }
    }

    async getArtistTopTracks(
        artistMbid: string,
        artistName: string,
        limit = 10,
    ) {
        const cacheKey = `lastfm:toptracks:${artistMbid || artistName}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const params: any = {
                method: "artist.getTopTracks",
                api_key: this.apiKey,
                format: "json",
                limit,
            };

            if (artistMbid) {
                params.mbid = artistMbid;
            } else {
                params.artist = artistName;
            }

            const data = await this.request(params);

            const tracks = data.toptracks?.track || [];

            // Cache for 7 days
            try {
                await redisClient.setEx(
                    cacheKey,
                    604800,
                    JSON.stringify(tracks),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }

            return tracks;
        } catch (error) {
            this.logReadFailure(
                `Last.fm top tracks error for ${artistName}:`,
                error,
            );
            return [];
        }
    }

    async getArtistTopAlbums(
        artistMbid: string,
        artistName: string,
        limit = 10,
    ) {
        const cacheKey = `lastfm:topalbums:${artistMbid || artistName}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const params: any = {
                method: "artist.getTopAlbums",
                api_key: this.apiKey,
                format: "json",
                limit,
            };

            if (artistMbid) {
                params.mbid = artistMbid;
            } else {
                params.artist = artistName;
            }

            const data = await this.request(params);

            const albums = data.topalbums?.album || [];

            // Cache for 7 days
            try {
                await redisClient.setEx(
                    cacheKey,
                    604800,
                    JSON.stringify(albums),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }

            return albums;
        } catch (error) {
            this.logReadFailure(
                `Last.fm top albums error for ${artistName}:`,
                error,
            );
            return [];
        }
    }

    /**
     * Get detailed artist info including real images
     */
    async getArtistInfo(artistName: string, mbid?: string) {
        try {
            const params: any = {
                method: "artist.getinfo",
                api_key: this.apiKey,
                format: "json",
            };

            if (mbid) {
                params.mbid = mbid;
            } else {
                params.artist = artistName;
            }

            const data = await this.request(params);
            const artist = data.artist;

            // Normalize arrays before returning
            if (artist) {
                return {
                    ...artist,
                    image: normalizeToArray(artist.image),
                    tags: artist.tags
                        ? {
                              ...artist.tags,
                              tag: normalizeToArray(artist.tags.tag),
                          }
                        : artist.tags,
                    similar: artist.similar
                        ? {
                              ...artist.similar,
                              artist: normalizeToArray(artist.similar.artist),
                          }
                        : artist.similar,
                };
            }

            return artist;
        } catch (error) {
            this.logReadFailure(
                `Last.fm artist info error for ${artistName}:`,
                error,
            );
            return null;
        }
    }

    /**
     * Extract the best available image from Last.fm image array
     */
    public getBestImage(imageArray: any[]): string | null {
        if (!imageArray || !Array.isArray(imageArray)) {
            return null;
        }

        // Try extralarge first, then large, then medium, then small
        const image =
            imageArray.find((img: any) => img.size === "extralarge")?.[
                "#text"
            ] ||
            imageArray.find((img: any) => img.size === "large")?.["#text"] ||
            imageArray.find((img: any) => img.size === "medium")?.["#text"] ||
            imageArray.find((img: any) => img.size === "small")?.["#text"];

        // Filter out empty/placeholder images
        if (
            !image ||
            image === "" ||
            image.includes("2a96cbd8b46e442fc41c2b86b821562f")
        ) {
            return null;
        }

        return image;
    }

    private isInvalidArtistName(name?: string | null) {
        if (!name) return true;
        const normalized = name.trim().toLowerCase();
        return (
            normalized.length === 0 ||
            normalized === "unknown" ||
            normalized === "various artists"
        );
    }

    private normalizeName(name: string | undefined | null) {
        return (name || "").trim().toLowerCase();
    }

    private normalizeKey(name: string | undefined | null) {
        return this.normalizeName(name)
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]/g, "");
    }

    private getArtistKey(artist: any) {
        return (
            artist.mbid || this.normalizeKey(artist.name) || artist.url || ""
        );
    }

    private isDuplicateArtist(existing: any[], candidate: any) {
        const candidateKey = this.getArtistKey(candidate);
        if (!candidateKey) {
            return true;
        }

        for (const entry of existing) {
            const entryKey = this.getArtistKey(entry);
            if (entryKey && entryKey === candidateKey) {
                return true;
            }

            const nameSimilarity = fuzz.ratio(
                this.normalizeName(entry.name),
                this.normalizeName(candidate.name),
            );

            if (nameSimilarity >= 95) {
                return true;
            }
        }

        return false;
    }

    private isStandaloneSingle(albumName: string, trackName: string) {
        const albumLower = albumName.toLowerCase();
        const trackLower = trackName.toLowerCase();

        return (
            albumLower === trackLower ||
            albumLower === `${trackLower} - single` ||
            albumLower.endsWith(" - single") ||
            albumLower.endsWith(" (single)")
        );
    }

    async enrichSimilarArtists(similar: SimilarArtist[], limit = 6) {
        const capped = similar.slice(0, limit);

        const enriched = await Promise.all(
            capped.map((s) =>
                this.buildArtistSearchResult(
                    {
                        name: s.name,
                        mbid: s.mbid,
                        listeners: 0,
                        url: s.url,
                        image: [],
                    },
                    true,
                ),
            ),
        );

        return enriched.filter(Boolean);
    }

    private async buildArtistSearchResult(artist: any, enrich: boolean) {
        const baseResult = {
            type: "music",
            id: artist.mbid || artist.name,
            name: artist.name,
            listeners: parseInt(artist.listeners || "0", 10),
            url: artist.url,
            image: this.getBestImage(normalizeToArray(artist.image)),
            mbid: artist.mbid,
            bio: null,
            tags: [] as string[],
        };

        if (!enrich) {
            return baseResult;
        }

        const [info, fanartImage] = await Promise.all([
            this.getArtistInfo(artist.name, artist.mbid),
            artist.mbid
                ? fanartService
                      .getArtistImage(artist.mbid)
                      .catch(() => null as string | null)
                : Promise.resolve<string | null>(null),
        ]);

        let resolvedImage =
            fanartImage ||
            (info ? this.getBestImage(info.image) : null) ||
            baseResult.image;

        if (!resolvedImage) {
            resolvedImage = await deezerService
                .getArtistImageStrict(artist.name)
                .catch(() => null as string | null);
        }

        return {
            ...baseResult,
            image: resolvedImage,
            bio: info?.bio?.summary || info?.bio?.content || null,
            tags: info?.tags?.tag?.map((t: any) => t.name) || [],
        };
    }

    private async buildTrackSearchResult(track: any, enrich: boolean) {
        if (this.isInvalidArtistName(track.artist)) {
            return null;
        }

        const baseResult = {
            type: "track",
            id: track.mbid || `${track.artist}-${track.name}`,
            name: track.name,
            artist: track.artist,
            album: track.album || null,
            listeners: parseInt(track.listeners || "0", 10),
            url: track.url,
            image: this.getBestImage(normalizeToArray(track.image)),
            mbid: track.mbid,
        };

        if (!enrich) {
            return baseResult;
        }

        const trackInfo = await this.getTrackInfo(
            track.artist,
            track.name,
        ).catch(() => null);

        let albumName = trackInfo?.album?.title || baseResult.album;
        let albumArt =
            this.getBestImage(trackInfo?.album?.image) || baseResult.image;

        if (albumName && this.isStandaloneSingle(albumName, track.name)) {
            return null;
        }

        if (!albumArt) {
            albumArt = await deezerService
                .getArtistImage(track.artist)
                .catch(() => null as string | null);
        }

        return {
            ...baseResult,
            album: albumName,
            image: albumArt,
        };
    }

    /** Drop weak and repeated name matches, then put the best known artists first. */
    private rankArtists(query: string, artists: any[]): any[] {
        const queryLower = query.toLowerCase().trim();
        const words = queryLower.split(/\s+/).filter(Boolean);
        const minWordMatches =
            words.length <= 2 ? words.length : Math.max(1, words.length - 1);

        const escapeRegex = (text: string) =>
            text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const wordMatchers = words.map((word) => {
            if (word.length <= 2) {
                return (candidate: string) => candidate.includes(word);
            }
            const regex = new RegExp(`\\b${escapeRegex(word)}\\b`);
            return (candidate: string) => regex.test(candidate);
        });

        const scoredArtists = artists
            .map((artist: any) => {
                const normalizedName = this.normalizeName(artist.name);
                const similarity = fuzz.token_set_ratio(
                    queryLower,
                    normalizedName,
                );
                const listeners = parseInt(artist.listeners || "0", 10);
                const hasMbid = Boolean(artist.mbid);
                const wordMatches = wordMatchers.filter((matcher) =>
                    matcher(normalizedName),
                ).length;

                return {
                    artist,
                    similarity,
                    listeners,
                    hasMbid,
                    wordMatches,
                };
            })
            .filter(
                ({
                    similarity,
                    wordMatches,
                }: {
                    similarity: number;
                    wordMatches: number;
                }) => {
                    if (!queryLower) return true;
                    return similarity >= 75 || wordMatches >= minWordMatches;
                },
            )
            .sort((a: any, b: any) => {
                return (
                    Number(b.hasMbid) - Number(a.hasMbid) ||
                    b.wordMatches - a.wordMatches ||
                    b.listeners - a.listeners ||
                    b.similarity - a.similarity
                );
            });

        const uniqueArtists: any[] = [];

        for (const entry of scoredArtists) {
            const artist = entry.artist;
            if (this.isDuplicateArtist(uniqueArtists, artist)) {
                continue;
            }

            uniqueArtists.push(artist);
        }

        return uniqueArtists;
    }

    /** Report whether an API key is available. */
    async isConfigured(): Promise<boolean> {
        await this.ensureInitialized();
        return Boolean(this.apiKey);
    }

    /**
     * Read the matches of a search. Last.fm reports some failures in a normal
     * reply without them. A search that finds nothing still names an empty list.
     */
    private async requestCatalog(
        list: "track" | "artist",
        params: Record<string, unknown>,
    ): Promise<any[]> {
        await this.ensureInitialized();
        const data = await this.request({
            ...params,
            api_key: this.apiKey,
            format: "json",
        });
        const found = data?.results?.[`${list}matches`]?.[list];
        const rows: any[] = normalizeToArray(found);
        const isEmpty =
            (Array.isArray(found) && found.length === 0) ||
            data?.results?.["opensearch:totalResults"] === "0";
        // Only songs carry the name of an artist next to their own.
        const isUsable = (row: any) =>
            row?.name && (list === "artist" || row.artist?.trim?.());
        if (!isEmpty && !rows.some(isUsable))
            throw new Error("Last.fm search returned no results");
        return rows;
    }

    /**
     * Read one page of raw song results. Request failures propagate. `received`
     * counts the rows before unusable artists are dropped.
     */
    async searchCatalogTracks(
        query: string,
        page: { limit: number; page: number },
    ): Promise<{ rows: unknown[]; received: number }> {
        const tracks = await this.requestCatalog("track", {
            method: "track.search",
            track: query,
            ...page,
        });
        return {
            rows: tracks.filter(
                (track) => !this.isInvalidArtistName(track?.artist),
            ),
            received: tracks.length,
        };
    }

    /** Read raw artist results in ranked order. Request failures propagate. */
    async searchCatalogArtists(
        query: string,
        limit: number,
    ): Promise<unknown[]> {
        const artists = await this.requestCatalog("artist", {
            method: "artist.search",
            artist: query,
            limit,
        });
        return this.rankArtists(query, artists);
    }

    /**
     * Search for artists on Last.fm and fetch their detailed info with images
     */
    async searchArtists(query: string, limit = 20) {
        try {
            const data = await this.request({
                method: "artist.search",
                artist: query,
                api_key: this.apiKey,
                format: "json",
                limit,
            });

            const artists = data.results?.artistmatches?.artist || [];

            logger.debug(
                `\n [LAST.FM SEARCH] Found ${artists.length} artists (before filtering)`,
            );

            const uniqueArtists = this.rankArtists(query, artists);
            const limitedArtists = uniqueArtists.slice(0, limit);

            logger.debug(
                `  → Filtered to ${limitedArtists.length} relevant matches (limit: ${limit})`,
            );

            const enrichmentCount = Math.min(5, limitedArtists.length);
            const [enriched, fast] = await Promise.all([
                Promise.all(
                    limitedArtists
                        .slice(0, enrichmentCount)
                        .map((artist: any) =>
                            this.buildArtistSearchResult(artist, true),
                        ),
                ),
                Promise.all(
                    limitedArtists
                        .slice(enrichmentCount)
                        .map((artist: any) =>
                            this.buildArtistSearchResult(artist, false),
                        ),
                ),
            ]);

            return [...enriched, ...fast].filter(Boolean);
        } catch (error) {
            this.logReadFailure("Last.fm artist search error:", error);
            return [];
        }
    }

    /**
     * Search for tracks on Last.fm
     */
    async searchTracks(query: string, limit = 20) {
        try {
            const data = await this.request({
                method: "track.search",
                track: query,
                api_key: this.apiKey,
                format: "json",
                limit,
            });

            const tracks = data.results?.trackmatches?.track || [];

            logger.debug(
                `\n [LAST.FM TRACK SEARCH] Found ${tracks.length} tracks`,
            );

            const validTracks = tracks.filter(
                (track: any) => !this.isInvalidArtistName(track.artist),
            );
            const limitedTracks = validTracks.slice(0, limit);

            const enrichmentCount = Math.min(8, limitedTracks.length);

            const [enriched, fast] = await Promise.all([
                Promise.all(
                    limitedTracks
                        .slice(0, enrichmentCount)
                        .map((track: any) =>
                            this.buildTrackSearchResult(track, true),
                        ),
                ),
                Promise.all(
                    limitedTracks
                        .slice(enrichmentCount)
                        .map((track: any) =>
                            this.buildTrackSearchResult(track, false),
                        ),
                ),
            ]);

            return [...enriched, ...fast].filter(Boolean);
        } catch (error) {
            this.logReadFailure("Last.fm track search error:", error);
            return [];
        }
    }

    /**
     * Get detailed track info including album. Null when Last.fm does not know
     * the song. Request failures propagate.
     */
    async getTrackInfo(artistName: string, trackName: string) {
        try {
            const data = await this.request({
                method: "track.getInfo",
                artist: artistName,
                track: trackName,
                api_key: this.apiKey,
                format: "json",
            });

            const track = data.track;

            // Normalize arrays before returning
            if (track?.name) {
                return {
                    ...track,
                    toptags: track.toptags
                        ? {
                              ...track.toptags,
                              tag: normalizeToArray(track.toptags.tag),
                          }
                        : track.toptags,
                    album: track.album
                        ? {
                              ...track.album,
                              image: normalizeToArray(track.album.image),
                          }
                        : track.album,
                };
            }

            const code = lastFmErrorCode(data);
            if (code !== 6) throw new Error(`Last.fm sent no song: ${code}`);
            return null;
        } catch (error) {
            // Last.fm does not know many songs.
            if (isUnknownToLastFm(error)) return null;
            throw error;
        }
    }

    /**
     * Get the canonical artist name from Last.fm correction API
     * Resolves aliases and misspellings to official artist names
     *
     * @param artistName - The artist name to check for corrections
     * @returns The canonical artist name info, or null if no correction found
     *
     * @example
     * getArtistCorrection("of mice") // Returns { corrected: true, canonicalName: "Of Mice & Men", mbid: "..." }
     * getArtistCorrection("bjork")   // Returns { corrected: true, canonicalName: "Björk", mbid: "..." }
     */
    async getArtistCorrection(artistName: string) {
        try {
            return await this.lookUpArtistCorrection(artistName);
        } catch (error) {
            this.logReadFailure(
                `Last.fm correction error for ${artistName}:`,
                error,
            );
            return null;
        }
    }

    /** Store a correction for 30 days. A cache outage must not hold up a search. */
    private rememberCorrection(cacheKey: string, result: object | null): void {
        // The client queues commands without a limit while it reconnects.
        if (redisClient.isReady === false) return;
        redisClient
            .setEx(cacheKey, 2592000, JSON.stringify(result))
            .catch((err) => logger.warn("Redis set error:", err));
    }

    /** Look up a corrected artist name. Request failures propagate. */
    async lookUpArtistCorrection(artistName: string): Promise<{
        corrected: boolean;
        canonicalName: string;
        mbid?: string;
    } | null> {
        const cacheKey = `lastfm:correction:${artistName.toLowerCase().trim()}`;

        // Check cache first (30-day TTL)
        try {
            const cached =
                redisClient.isReady === false
                    ? null
                    : await withinBudget(
                          () => redisClient.get(cacheKey),
                          Date.now() + CORRECTION_CACHE_READ_MS,
                      );
            if (cached) {
                return cached === "null" ? null : JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const data = await this.request({
                method: "artist.getCorrection",
                artist: artistName,
                api_key: this.apiKey,
                format: "json",
            });

            // Last.fm can report a failure in a normal reply. Error 6 means that
            // it does not know the artist. Other replies name the corrections,
            // also when there are none.
            if (data?.error !== 6 && data?.corrections === undefined)
                throw new Error("Last.fm rejected the spelling lookup");
            const correction = data.corrections?.correction?.artist;

            if (!correction || !correction.name) {
                // Cache null result
                this.rememberCorrection(cacheKey, null);
                return null;
            }

            const result = {
                corrected:
                    correction.name.toLowerCase() !== artistName.toLowerCase(),
                canonicalName: correction.name,
                mbid: correction.mbid || undefined,
            };

            // Cache for 30 days
            this.rememberCorrection(cacheKey, result);

            return result;
        } catch (error: any) {
            // Error 6 = "Artist not found" - cache negative result
            if (error.response?.data?.error === 6) {
                this.rememberCorrection(cacheKey, null);
                return null;
            }
            throw error;
        }
    }

    /** Read the raw songs of the global chart in order. Failures propagate. */
    async getChartTracks(limit: number): Promise<unknown[]> {
        await this.ensureInitialized();
        const data = await this.request({
            method: "chart.getTopTracks",
            api_key: this.apiKey,
            format: "json",
            limit,
        });
        // Last.fm reports some failures in a normal reply without the list.
        if (!data?.tracks?.track)
            throw new Error("Last.fm chart returned no songs");
        return normalizeToArray(data.tracks.track);
    }

    /**
     * Get popular artists from Last.fm charts
     */
    async getTopChartArtists(limit = 20) {
        await this.ensureInitialized();

        // Return empty if no API key configured
        if (!this.apiKey) {
            logger.warn(
                "Last.fm: Cannot fetch chart artists - no API key configured",
            );
            return [];
        }

        const cacheKey = `lastfm:chart:artists:${limit}`;

        try {
            const cached = await redisClient.get(cacheKey);
            if (cached) {
                return JSON.parse(cached);
            }
        } catch (err) {
            logger.warn("Redis get error:", err);
        }

        try {
            const data = await this.request({
                method: "chart.getTopArtists",
                api_key: this.apiKey,
                format: "json",
                limit,
            });

            const artists = data.artists?.artist || [];

            // Get detailed info for each artist with images
            const detailedArtists = await Promise.all(
                artists.map(async (artist: any) => {
                    // Try to get image from Fanart.tv using MBID
                    let image = null;
                    if (artist.mbid) {
                        try {
                            image = await fanartService.getArtistImage(
                                artist.mbid,
                            );
                        } catch (error) {
                            // Silently fail
                        }
                    }

                    // Fallback to Deezer (most reliable)
                    if (!image) {
                        try {
                            const deezerImage =
                                await deezerService.getArtistImage(artist.name);
                            if (deezerImage) {
                                image = deezerImage;
                            }
                        } catch (error) {
                            // Silently fail
                        }
                    }

                    // Last fallback to Last.fm images (but filter placeholders)
                    if (!image) {
                        const lastFmImage = this.getBestImage(
                            normalizeToArray(artist.image),
                        );
                        if (
                            lastFmImage &&
                            !lastFmImage.includes(
                                "2a96cbd8b46e442fc41c2b86b821562f",
                            )
                        ) {
                            image = lastFmImage;
                        }
                    }

                    return {
                        type: "music",
                        id: artist.mbid || artist.name,
                        name: artist.name,
                        listeners: parseInt(artist.listeners || "0"),
                        playCount: parseInt(artist.playcount || "0"),
                        url: artist.url,
                        image,
                        mbid: artist.mbid,
                    };
                }),
            );

            // Cache for 6 hours (charts update frequently)
            try {
                await redisClient.setEx(
                    cacheKey,
                    21600,
                    JSON.stringify(detailedArtists),
                );
            } catch (err) {
                logger.warn("Redis set error:", err);
            }

            return detailedArtists;
        } catch (error) {
            this.logReadFailure("Last.fm chart artists error:", error);
            return [];
        }
    }
}

export const lastFmService = new LastFmService();
import { toErrorMessage } from "../utils/errors";
