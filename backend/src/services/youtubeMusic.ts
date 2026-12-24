/**
 * YouTube Music Service
 *
 * Communicates with the ytmusic-streamer FastAPI sidecar over HTTP.
 * Provides search, browse, library, authentication, and stream-proxying
 * capabilities. Audio is streamed through the sidecar (never saved to disk).
 *
 * OAuth credentials belong to a listener. Device exchanges stay separate
 * until the backend saves the grant for that listener.
 */

import axios, { AxiosInstance } from "axios";
import http from "node:http";
import type { Readable } from "node:stream";
import {
    requireYoutubeVideoId,
    youtubeVideoIdSchema,
} from "./remoteProviders/streamInput";
import {
    readYouTubeAlbum,
    readYouTubeArtist,
    readYouTubeSong,
    youtubeCatalogId,
} from "./remoteProviders/youtubeDetail";
import { getHttpErrorStatus, streamError } from "./remoteProviders/response";
import { mapWithConcurrency } from "./trackBatch";
import {
    readYouTubeWithRetry,
    YouTubeReadStopped,
} from "./remoteProviders/youtubeRetry";
import {
    readYouTubeSearch,
    UNNAMED_YOUTUBE_ARTISTS,
    readYouTubeBatch,
} from "./remoteProviders/youtubeSearchResponse";
import { readYouTubeStreamInfo } from "./remoteProviders/youtubeStreamInfo";
import https from "node:https";
import { config } from "../config";
import { logger } from "../utils/logger";
import { asPlainObject } from "../utils/plainObject";
import type { CanonicalMediaSearchResult } from "@soundspan/media-metadata-contract";
import { cachedSingleflight } from "../utils/singleflight";
import {
    confirmYouTubeCredentialUpdate,
    readYouTubeAuthStatus,
    readYouTubeDevice,
    readYouTubePoll,
} from "./youtubeMusicAuthResponses";

/** Upper bound on match text fed to sanitizeQuery (CodeQL js/polynomial-redos). */
const MAX_MATCH_QUERY_INPUT_LENGTH = 1024;

// ── Sidecar URL ────────────────────────────────────────────────────
const YTMUSIC_STREAMER_URL = config.ytmusicStreamer.url;
const SIDECAR_AGENT_OPTIONS = {
    keepAlive: true,
    maxSockets: 64,
    maxFreeSockets: 16,
};
const SIDE_CAR_HTTP_AGENT = new http.Agent(SIDECAR_AGENT_OPTIONS);
const SIDE_CAR_HTTPS_AGENT = new https.Agent(SIDECAR_AGENT_OPTIONS);
const AVAILABILITY_CACHE_TTL_MS = 10_000;
// The sidecar's default YTMUSIC_BROWSE_TIMEOUT is 30 seconds. Leave margin so
// its sanitized 503/504 response reaches the backend before Axios times out.
const LIBRARY_PLAYLISTS_TIMEOUT_MS = 35_000;
const DETAIL_TIMEOUT_MS = 30_000;

function detailError(
    error: unknown,
    deadline: AbortSignal,
    caller?: AbortSignal,
) {
    if (caller?.aborted)
        return new DOMException("YouTube Music lookup cancelled", "AbortError");
    const code = asPlainObject(error).code;
    if (deadline.aborted || code === "ETIMEDOUT" || code === "ECONNABORTED")
        return new YouTubeReadStopped(504);
    return new YouTubeReadStopped(getHttpErrorStatus(error));
}

// ── Types ──────────────────────────────────────────────────────────

/** Confirmed connection state and a known, public status reason. */
export type YtMusicAuthStatus = ReturnType<typeof readYouTubeAuthStatus>;

/** Validated device authorization fields for the connecting listener. */
export type YtMusicDeviceCode = ReturnType<typeof readYouTubeDevice>;

/** Only a successful device exchange carries a credential for encrypted storage. */
export type YtMusicDeviceCodePollResult = ReturnType<typeof readYouTubePoll>;

/** Catalog records with a validated result list and count. */
export type YtMusicSearchResult = ReturnType<typeof readYouTubeSearch>;

export interface YtMusicCanonicalSearchResponse {
    query: string;
    filter: "songs" | "albums" | "artists" | "videos" | null;
    total: number;
    results: CanonicalMediaSearchResult[];
}

/** Album and ordered tracks, including the listener's like status. */
export type YtMusicAlbum = ReturnType<typeof readYouTubeAlbum>;

/** Artist details with catalog previews. */
export type YtMusicArtist = ReturnType<typeof readYouTubeArtist>;

/** Recording details used for playback and placeholder repair. */
export type YtMusicSong = ReturnType<typeof readYouTubeSong>;

/** Metadata available to the player. The sidecar retains the stream location. */
export type YtMusicStreamInfo = ReturnType<typeof readYouTubeStreamInfo>;

/** Shared stream quality parser and supported values. */
export {
    normalizeYtMusicStreamQuality,
    type YtMusicStreamQuality,
} from "./remoteProviders/streamInput";

export interface YtMusicMixPreview {
    playlistId: string;
    title: string;
    description: string;
    thumbnails: Array<{ url: string; width: number }>;
    count: string | null;
}

// The route and the YouTube Music batch endpoint accept at most 50 queries.
const MAX_MATCH_TRACKS = 50;
// A label in brackets or after a dash that names another recording of a song.
const NAMED_VERSION =
    /(?:[([]|\s-\s)[^()[\]]*\b(?:live|remix|mix|edit|acoustic|demo|instrumental|session|unplugged|re-?record(?:ed|ing)|alternat(?:e|ive)|take|outtake|rehearsal)\b/i;
// "Clean" in any label, but not as the name of a guest such as Clean Bandit.
const CLEAN_LABEL =
    /(?:[([,]|\s-\s).*?(?<!(?:\bfeat|\bft|\bfeaturing|\bwith|\band|&|\bx)\.?\s+)\bclean\b(?!\s+bandit)/i;
const LABEL = /[([]([^()[\]]*)[)\]]|\s-\s(.+)$/g;
const GUEST_OR_EDITION =
    /^\s*(?:feat|ft|featuring|with)\b|\b(?:re-?master(?:ed)?|deluxe|explicit|album version|official)\b/i;
const CLEAN_ENDING = /(?:\s-|,)\s*clean(?: version)?\s*$/i;
type FoundTrack = {
    videoId: string;
    title: string;
    /** Missing when YouTube Music names no artist. */
    artist?: string;
    album?: string;
    duration: number;
};
type TrackMatch = FoundTrack | null;

function canChangeQuery(error: unknown) {
    if (error instanceof YouTubeReadStopped && error.reason === "pause")
        return false;
    if (error instanceof YouTubeReadStopped && error.tryNextQuery) return true;
    const status = getHttpErrorStatus(error);
    return (
        status !== undefined &&
        status !== 429 &&
        status !== 401 &&
        status !== 403
    );
}

interface YtMusicMatchInput {
    artist: string;
    title: string;
    albumTitle?: string;
    duration?: number;
    isrc?: string;
}

/**
 * Safely extract a numeric duration (in seconds) from a YT Music result.
 * The sidecar returns `duration_seconds` (int) and `duration` (string like "3:45").
 * If `duration_seconds` is missing or 0, parse the text representation.
 */
function parseDuration(item: any): number {
    if (item.duration_seconds && typeof item.duration_seconds === "number") {
        return item.duration_seconds;
    }
    if (typeof item.duration === "number" && item.duration > 0) {
        return item.duration;
    }
    if (typeof item.duration === "string" && item.duration.includes(":")) {
        const parts = item.duration.split(":").map(Number);
        if (parts.length === 3)
            return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
    }
    return 0;
}

function normalizeText(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
}

function resolvePrimaryArtist(item: Record<string, unknown>): string {
    const artist = normalizeText(item.artist);
    if (artist) {
        return artist;
    }

    const artists = item.artists;
    if (Array.isArray(artists)) {
        for (const entry of artists) {
            if (typeof entry === "string") {
                const normalized = normalizeText(entry);
                if (normalized) return normalized;
                continue;
            }
            if (entry && typeof entry === "object") {
                const name = normalizeText(
                    (entry as Record<string, unknown>).name,
                );
                if (name) return name;
            }
        }
    }

    return "Unknown Artist";
}

function resolveAlbumTitle(item: Record<string, unknown>): string | null {
    const album = item.album;
    if (typeof album === "string") {
        return normalizeText(album);
    }
    if (album && typeof album === "object") {
        const record = album as Record<string, unknown>;
        return normalizeText(record.title) ?? normalizeText(record.name);
    }
    return null;
}

function resolveThumbnailUrl(item: Record<string, unknown>): string | null {
    const thumbnails = item.thumbnails;
    if (!Array.isArray(thumbnails)) return null;
    for (const thumb of thumbnails) {
        if (!thumb || typeof thumb !== "object") continue;
        const url = normalizeText((thumb as Record<string, unknown>).url);
        if (url) return url;
    }
    return null;
}

function toCanonicalSearchResultItem(
    item: unknown,
): CanonicalMediaSearchResult | null {
    if (!item || typeof item !== "object") {
        return null;
    }

    const record = item as Record<string, unknown>;
    const providerTrackId = normalizeText(record.videoId);
    const title = normalizeText(record.title);

    if (!providerTrackId || !title) {
        return null;
    }

    const durationSecRaw = parseDuration(record);
    const durationSec =
        Number.isFinite(durationSecRaw) && durationSecRaw > 0
            ? durationSecRaw
            : null;

    return {
        source: "youtube",
        provider: "ytmusic",
        providerTrackId,
        title,
        artistName: resolvePrimaryArtist(record),
        albumTitle: resolveAlbumTitle(record),
        durationSec,
        thumbnailUrl: resolveThumbnailUrl(record),
        raw: record,
    };
}

// ── Service ────────────────────────────────────────────────────────

class YouTubeMusicService {
    private client: AxiosInstance;
    private readonly loadAvailability = cachedSingleflight(async () => {
        try {
            const res = await this.client.get("/health", { timeout: 5_000 });
            return res.status === 200;
        } catch {
            return false;
        }
    }, AVAILABILITY_CACHE_TTL_MS);
    private static readonly UNDESIRED_MISMATCH_TERMS = [
        "karaoke",
        "tribute",
        "cover",
        "soundalike",
        "sound alike",
        "nightcore",
        "sped up",
        "slowed",
    ];
    private static readonly VERSION_MISMATCH_TERMS = [
        "live",
        "acoustic",
        "instrumental",
        "remix",
        "edit",
        "version",
        "re-recorded",
        "rerecorded",
    ];

    constructor() {
        this.client = axios.create({
            baseURL: YTMUSIC_STREAMER_URL,
            timeout: 30_000,
            httpAgent: SIDE_CAR_HTTP_AGENT,
            httpsAgent: SIDE_CAR_HTTPS_AGENT,
            // Authenticate to the sidecar (F31). Omitted when unset so the
            // sidecar rejects fail-closed rather than us sending a blank header.
            ...(config.internalApiSecret
                ? { headers: { "x-internal-secret": config.internalApiSecret } }
                : {}),
        });
    }

    // ── Health / Status ────────────────────────────────────────────

    /**
     * Check whether the sidecar is reachable.
     */
    async isAvailable(): Promise<boolean> {
        return this.loadAvailability();
    }

    /**
     * Check whether a specific user is authenticated with YouTube Music.
     */
    async getAuthStatus(userId: string): Promise<YtMusicAuthStatus> {
        const res = await this.client.get<unknown>("/auth/status", {
            params: { user_id: userId },
        });
        return readYouTubeAuthStatus(res.data);
    }

    // ── OAuth Credential Restore ───────────────────────────────────

    /**
     * Write OAuth JSON to the sidecar for a specific user (used to restore
     * credentials from the DB on first request).
     */
    async restoreOAuth(userId: string, oauthJson: string): Promise<void> {
        await this.restoreOAuthWithCredentials(userId, oauthJson);
    }

    /**
     * Clear stored OAuth credentials in the sidecar for a specific user.
     */
    async clearAuth(userId: string): Promise<void> {
        const res = await this.client.post<unknown>("/auth/clear", null, {
            params: { user_id: userId },
        });
        confirmYouTubeCredentialUpdate(res.data);
    }

    // ── Device Code OAuth Flow ─────────────────────────────────────

    /**
     * Initiate the Google OAuth device code flow.
     * Returns a user_code and verification_url for the user to visit.
     */
    async initiateDeviceAuth(
        clientId: string,
        clientSecret: string,
    ): Promise<YtMusicDeviceCode> {
        const res = await this.client.post<unknown>("/auth/device-code", {
            client_id: clientId,
            client_secret: clientSecret,
        });
        return readYouTubeDevice(res.data);
    }

    /**
     * Exchange a device code without changing any listener's credentials.
     */
    async pollDeviceAuth(
        clientId: string,
        clientSecret: string,
        deviceCode: string,
    ): Promise<YtMusicDeviceCodePollResult> {
        const res = await this.client.post<unknown>(
            "/auth/device-code/exchange",
            {
                client_id: clientId,
                client_secret: clientSecret,
                device_code: deviceCode,
            },
        );
        return readYouTubePoll(res.data);
    }

    /**
     * Restore OAuth credentials to the sidecar, including client credentials
     * for OAuthCredentials support.
     */
    async restoreOAuthWithCredentials(
        userId: string,
        oauthJson: string,
        clientId?: string,
        clientSecret?: string,
    ): Promise<void> {
        const body: Record<string, string> = { oauth_json: oauthJson };
        if (clientId && clientSecret) {
            body.client_id = clientId;
            body.client_secret = clientSecret;
        }
        const res = await this.client.post<unknown>("/auth/restore", body, {
            params: { user_id: userId },
        });
        confirmYouTubeCredentialUpdate(res.data);
    }

    // ── Search ─────────────────────────────────────────────────────

    /** Search public catalog entries with one bounded retry budget. */
    async search(
        userId: string,
        query: string,
        filter?: "songs" | "albums" | "artists" | "videos",
        signal?: AbortSignal,
        limit?: number,
    ): Promise<YtMusicSearchResult> {
        const data = await readYouTubeWithRetry(
            "search",
            async (transport) => {
                const res = await this.client.post<unknown>(
                    "/search",
                    { query, filter, limit },
                    { ...transport, params: { user_id: userId } },
                );
                return res.data;
            },
            signal,
        );
        return readYouTubeSearch(data);
    }

    async searchCanonical(
        userId: string,
        query: string,
        filter?: "songs" | "albums" | "artists" | "videos",
        options: { limit?: number; signal?: AbortSignal } = {},
    ): Promise<YtMusicCanonicalSearchResponse> {
        const rawResult = await this.search(
            userId,
            query,
            filter,
            options.signal,
            options.limit,
        );
        const canonicalResults = Array.isArray(rawResult.results)
            ? rawResult.results
                  .map((item) => toCanonicalSearchResultItem(item))
                  .filter(
                      (item): item is CanonicalMediaSearchResult =>
                          item !== null,
                  )
            : [];

        return {
            query,
            filter: filter ?? null,
            total:
                typeof rawResult.total === "number" &&
                Number.isFinite(rawResult.total)
                    ? rawResult.total
                    : canonicalResults.length,
            results: canonicalResults,
        };
    }

    // ── Browse ─────────────────────────────────────────────────────

    private async readDetail(
        kind: "album" | "artist" | "song",
        userId: string,
        id: string,
        signal?: AbortSignal,
    ): Promise<unknown> {
        const schema =
            kind === "song" ? youtubeVideoIdSchema : youtubeCatalogId;
        const parsed = schema.safeParse(id);
        if (!parsed.success)
            throw new Error("Invalid YouTube Music identifier");
        const deadline = AbortSignal.timeout(DETAIL_TIMEOUT_MS);
        const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
        try {
            active.throwIfAborted();
            const reply = await this.client.get<unknown>(
                `/${kind}/${encodeURIComponent(parsed.data)}`,
                {
                    params: { user_id: userId },
                    signal: active,
                    timeout: DETAIL_TIMEOUT_MS,
                    maxRedirects: 0,
                    allowAbsoluteUrls: false,
                    // Same JSON ceiling as album requests in youtubeDownload.
                    maxContentLength: 8 * 1024 * 1024,
                },
            );
            active.throwIfAborted();
            return reply.data;
        } catch (error) {
            throw detailError(error, deadline, signal);
        }
    }

    /** Fetch one album without retrying or following redirects. */
    async getAlbum(
        userId: string,
        browseId: string,
        signal?: AbortSignal,
    ): Promise<YtMusicAlbum> {
        const data = await this.readDetail("album", userId, browseId, signal);
        return readYouTubeAlbum(browseId, data);
    }

    /** Fetch one artist and its previews. */
    async getArtist(
        userId: string,
        channelId: string,
        signal?: AbortSignal,
    ): Promise<YtMusicArtist> {
        const data = await this.readDetail("artist", userId, channelId, signal);
        return readYouTubeArtist(channelId, data);
    }

    /** Fetch one recording by its exact video identifier. */
    async getSong(
        userId: string,
        videoId: string,
        signal?: AbortSignal,
    ): Promise<YtMusicSong> {
        const data = await this.readDetail("song", userId, videoId, signal);
        return readYouTubeSong(videoId, data);
    }

    // ── Streaming ──────────────────────────────────────────────────

    /** Read validated player metadata without forwarding the sidecar URL. */
    async getStreamInfo(
        userId: string,
        videoId: string,
        quality?: string,
        signal?: AbortSignal,
    ): Promise<YtMusicStreamInfo> {
        const id = requireYoutubeVideoId(videoId);
        const params: Record<string, string> = { user_id: userId };
        if (quality) params.quality = quality;
        const data = await readYouTubeWithRetry(
            "streamInfo",
            async (transport) => {
                const res = await this.client.get<unknown>(
                    `/stream/${encodeURIComponent(id)}`,
                    { ...transport, params },
                );
                return res.data;
            },
            signal,
        );
        return readYouTubeStreamInfo(id, data);
    }

    /**
     * Open a proxied audio stream. The caller owns the body until handoff.
     */
    async getStreamProxy(
        userId: string,
        videoId: string,
        quality?: string,
        rangeHeader?: string,
        signal?: AbortSignal,
    ) {
        const params: Record<string, string> = { user_id: userId };
        if (quality) params.quality = quality;

        const headers: Record<string, string> = {};
        if (rangeHeader) headers["Range"] = rangeHeader;

        const id = requireYoutubeVideoId(videoId);
        const response = await this.client
            .get<Readable>(`/proxy/${encodeURIComponent(id)}`, {
                allowAbsoluteUrls: false,
                maxRedirects: 0,
                params,
                headers,
                responseType: "stream",
                ...(signal ? { signal } : {}),
                timeout: 120_000,
            })
            .catch((cause: unknown) => {
                throw streamError("YouTube Music", cause);
            });
        const { data, status, headers: responseHeaders } = response;
        return { data, status, headers: responseHeaders };
    }

    // ── Library ────────────────────────────────────────────────────

    async getLibrarySongs(userId: string, limit = 100): Promise<any[]> {
        const res = await this.client.get("/library/songs", {
            params: { user_id: userId, limit },
        });
        return res.data.songs;
    }

    async getLibraryAlbums(userId: string, limit = 100): Promise<any[]> {
        const res = await this.client.get("/library/albums", {
            params: { user_id: userId, limit },
        });
        return res.data.albums;
    }

    /**
     * Get user's library playlists from YouTube Music.
     * When mixesOnly is true, filters to auto-generated/personalized mixes only.
     */
    async getLibraryPlaylists(
        userId: string,
        limit = 25,
        mixesOnly = false,
    ): Promise<YtMusicMixPreview[]> {
        const res = await this.client.get("/library/playlists", {
            params: { user_id: userId, limit, mixes_only: mixesOnly },
            timeout: LIBRARY_PLAYLISTS_TIMEOUT_MS,
        });
        return res.data.playlists ?? [];
    }

    // ── Gap-Fill Matching ──────────────────────────────────────────

    /**
     * Run multiple search queries against the sidecar concurrently.
     * The sidecar executes all queries in parallel via asyncio.gather,
     * so N queries take ~1 round-trip instead of N sequential ones.
     */
    async searchBatch(
        userId: string,
        queries: Array<{
            query: string;
            filter?: "songs" | "albums" | "artists" | "videos";
            limit?: number;
        }>,
    ) {
        const data = await readYouTubeWithRetry(
            "searchBatch",
            async (transport) => {
                const res = await this.client.post<unknown>(
                    "/search/batch",
                    { queries },
                    {
                        ...transport,
                        params: { user_id: userId },
                    },
                );
                return res.data;
            },
        );
        return readYouTubeBatch(data, queries.length);
    }

    /** Match positions in one album, keeping partial hits if the second batch fails. */
    async findMatchesForAlbum(
        userId: string,
        tracks: YtMusicMatchInput[],
    ): Promise<TrackMatch[]> {
        if (!tracks.length) return [];
        if (tracks.length > MAX_MATCH_TRACKS)
            throw new RangeError("At most 50 YouTube Music tracks per batch");
        let matches: TrackMatch[];
        try {
            matches = await this.matchBatch(userId, tracks, "songs");
        } catch (error) {
            if (!canChangeQuery(error)) {
                logger.child("YouTubeMusic").warn("Album search stopped");
                return tracks.map(() => null);
            }
            logger
                .child("YouTubeMusic")
                .warn("Batch search failed, trying individual tracks");
            return this.individualMatches(userId, tracks);
        }
        const missing = matches.flatMap((match, i) =>
            match === null ? [i] : [],
        );
        if (!missing.length) return matches;
        const remaining = missing.map((i) => tracks[i]);
        let extra: TrackMatch[];
        try {
            extra = await this.matchBatch(userId, remaining, "album");
        } catch {
            logger.child("YouTubeMusic").warn("Batch fallback search failed");
            return matches;
        }
        missing.forEach((index, i) => {
            matches[index] = extra[i];
        });
        return matches;
    }

    private async matchBatch(
        userId: string,
        tracks: YtMusicMatchInput[],
        mode: "songs" | "album",
    ): Promise<TrackMatch[]> {
        const queries = tracks.map((track) => {
            const short = this.shortQuery(track);
            if (mode === "songs")
                return { query: short, filter: "songs" as const, limit: 6 };
            return {
                query: this.albumQuery(short, track.albumTitle),
                limit: 8,
            };
        });
        const rows = await this.searchBatch(userId, queries);
        return tracks.map((track, i) => {
            const row = rows[i];
            if (!row || row.error || !Array.isArray(row.results)) return null;
            const song = this.selectBestCandidate(track, row.results);
            return song ? this.toMatchResult(song, track.title) : null;
        });
    }

    private shortQuery(track: YtMusicMatchInput) {
        return (
            this.sanitizeQuery(track.artist) +
            " " +
            this.sanitizeQuery(track.title)
        );
    }

    private albumQuery(short: string, title?: string) {
        const album = title ? this.sanitizeQuery(title) : "";
        return album ? short + " " + album : short;
    }

    private individualMatches(userId: string, tracks: YtMusicMatchInput[]) {
        // Match the sidecar's default batch concurrency. Stop this album on
        // overload and keep earlier successes at their original positions.
        const group = new AbortController();
        return mapWithConcurrency(tracks, 3, async (track) => {
            if (group.signal.aborted) return null;
            return this.matchTrack(userId, track, group);
        });
    }

    /**
     * Sanitize a search query for YouTube Music.
     * Strips characters that cause HTTP 400 from Google's API:
     * parentheses, brackets, featuring tags, remaster suffixes, etc.
     */
    private sanitizeQuery(text: string): string {
        // The strip patterns below are quadratic on long inputs, and the match
        // routes take artist/title text from the request body. Truncating first
        // bounds their cost; no real artist, title, or album name is this long.
        return text
            .slice(0, MAX_MATCH_QUERY_INPUT_LENGTH)
            .replace(/\s*\(.*?\)\s*/g, " ") // Remove (Deluxe Edition), (feat. X), etc.
            .replace(/\s*\[.*?\]\s*/g, " ") // Remove [Remastered], [Explicit], etc.
            .replace(/[^\p{L}\p{N}\s'-]/gu, " ") // Keep letters, numbers, spaces, hyphens, apostrophes
            .replace(/\s+/g, " ") // Collapse whitespace
            .trim();
    }

    private normaliseLoose(text: string): string {
        return this.sanitizeQuery(text || "")
            .toLowerCase()
            .replace(/['\u2019]/g, "")
            .replace(/[^\p{L}\p{N}\s]/gu, " ")
            .replace(/\s+/g, " ")
            .trim();
    }

    private normaliseCompact(text: string): string {
        return this.normaliseLoose(text).replace(/\s+/g, "");
    }

    private tokenOverlapScore(a: string, b: string): number {
        if (!a || !b) return 0;
        const aTokens = new Set(a.split(" ").filter(Boolean));
        const bTokens = new Set(b.split(" ").filter(Boolean));
        if (!aTokens.size || !bTokens.size) return 0;
        let intersection = 0;
        for (const token of aTokens) {
            if (bTokens.has(token)) intersection++;
        }
        const union = new Set([...aTokens, ...bTokens]).size;
        return union > 0 ? intersection / union : 0;
    }

    private textSimilarity(expected: string, candidate: string): number {
        const lhs = this.normaliseLoose(expected);
        const rhs = this.normaliseLoose(candidate);
        if (!lhs || !rhs) return 0;
        if (lhs === rhs) return 1;

        const lhsCompact = lhs.replace(/\s+/g, "");
        const rhsCompact = rhs.replace(/\s+/g, "");
        if (lhsCompact === rhsCompact) return 0.98;

        const overlap = this.tokenOverlapScore(lhs, rhs);
        const containsBonus = lhs.includes(rhs) || rhs.includes(lhs) ? 0.1 : 0;
        return Math.min(1, overlap * 0.9 + containsBonus);
    }

    private hasTerm(text: string, term: string): boolean {
        return this.normaliseLoose(text).includes(term);
    }

    /** Labels that can name another recording, such as "take 2" or "demo". */
    private versionLabels(title: string): string {
        return [...title.matchAll(LABEL)]
            .map(([, bracketed, dashed]) => bracketed ?? dashed ?? "")
            .filter((label) => !GUEST_OR_EDITION.test(label))
            .map((label) => label.replace(/\bversion\b/i, " "))
            .map((label) => this.normaliseLoose(label))
            .join(" ");
    }

    private mismatchPenalty(
        expectedTitle: string,
        candidateTitle: string,
    ): number {
        let penalty = 0;

        for (const term of YouTubeMusicService.UNDESIRED_MISMATCH_TERMS) {
            if (
                !this.hasTerm(expectedTitle, term) &&
                this.hasTerm(candidateTitle, term)
            ) {
                penalty += 0.25;
            }
        }

        // Titles name a version in brackets, which hasTerm would drop.
        const [expected, found] = [expectedTitle, candidateTitle].map((title) =>
            title
                .replace(/[()[\]]/g, " ")
                .replace(/\bclean version\b/i, "clean"),
        );
        for (const term of YouTubeMusicService.VERSION_MISMATCH_TERMS) {
            if (this.hasTerm(expected, term) !== this.hasTerm(found, term)) {
                penalty += 0.08;
            }
        }
        if (
            CLEAN_LABEL.test(expectedTitle) !== CLEAN_LABEL.test(candidateTitle)
        ) {
            penalty += 0.08;
        }
        if (
            this.versionLabels(expectedTitle) !==
            this.versionLabels(candidateTitle)
        ) {
            penalty += 0.08;
        }

        return Math.min(0.45, penalty);
    }

    private normaliseDurationSeconds(value?: number): number | null {
        if (
            typeof value !== "number" ||
            !Number.isFinite(value) ||
            value <= 0
        ) {
            return null;
        }
        const seconds =
            value > 10_000 ? Math.round(value / 1000) : Math.round(value);
        if (seconds <= 0 || seconds > 6 * 60 * 60) return null;
        return seconds;
    }

    private durationSimilarity(
        expected?: number,
        candidate?: number,
    ): number | null {
        const expectedSeconds = this.normaliseDurationSeconds(expected);
        const candidateSeconds = this.normaliseDurationSeconds(candidate);
        if (expectedSeconds === null || candidateSeconds === null) return null;

        const diff = Math.abs(expectedSeconds - candidateSeconds);
        if (diff <= 3) return 1;
        if (diff <= 7) return 0.9;
        if (diff <= 15) return 0.65;
        if (diff <= 30) return 0.35;
        return 0;
    }

    private extractCandidateArtists(candidate: any): string[] {
        const fromPrimary =
            typeof candidate?.artist === "string" && candidate.artist.trim()
                ? [candidate.artist]
                : [];
        const fromList = Array.isArray(candidate?.artists)
            ? candidate.artists.filter(
                  (artist: unknown) =>
                      typeof artist === "string" && artist.trim(),
              )
            : [];
        return Array.from(new Set([...fromPrimary, ...fromList]));
    }

    private extractCandidateAlbum(candidate: any): string {
        if (typeof candidate?.album === "string") return candidate.album;
        if (typeof candidate?.album?.name === "string")
            return candidate.album.name;
        if (typeof candidate?.album?.title === "string")
            return candidate.album.title;
        return "";
    }

    /**
     * Titles to compare. Brackets are dropped later, so open them when the
     * wanted title names a version: two remixes differ only in that name. A
     * clean ending goes like a clean label in brackets. The penalty covers it.
     */
    private comparableTitles(wanted: string, found: string): string[] {
        const titles = [wanted, found].map((title) =>
            title.replace(CLEAN_ENDING, ""),
        );
        if (!NAMED_VERSION.test(wanted)) return titles;
        return titles.map((title) => title.replace(/[()[\]]| - /g, " "));
    }

    private scoreCandidate(track: YtMusicMatchInput, candidate: any): number {
        // Request text has no limit of its own. The patterns need one.
        const [expectedTitle, candidateTitle] = [
            track.title,
            String(candidate?.title || ""),
        ].map((title) => title.slice(0, MAX_MATCH_QUERY_INPUT_LENGTH));
        const [wantedTitle, foundTitle] = this.comparableTitles(
            expectedTitle,
            candidateTitle,
        );
        const titleScore = this.textSimilarity(wantedTitle, foundTitle);
        const artistCandidates = this.extractCandidateArtists(candidate);
        const artistScore = artistCandidates.length
            ? Math.max(
                  ...artistCandidates.map((artistName) =>
                      this.textSimilarity(track.artist, artistName),
                  ),
              )
            : this.textSimilarity(track.artist, candidate?.artist || "");
        const albumScore =
            track.albumTitle && this.extractCandidateAlbum(candidate)
                ? this.textSimilarity(
                      track.albumTitle,
                      this.extractCandidateAlbum(candidate),
                  )
                : null;
        const durationScore = this.durationSimilarity(
            track.duration,
            parseDuration(candidate),
        );

        const weightedSignals: Array<{ score: number; weight: number }> = [
            { score: titleScore, weight: 0.56 },
            { score: artistScore, weight: 0.32 },
        ];
        if (albumScore !== null)
            weightedSignals.push({ score: albumScore, weight: 0.12 });
        if (durationScore !== null)
            weightedSignals.push({ score: durationScore, weight: 0.2 });

        const totalWeight = weightedSignals.reduce(
            (sum, entry) => sum + entry.weight,
            0,
        );
        let score =
            totalWeight > 0
                ? weightedSignals.reduce(
                      (sum, entry) => sum + entry.score * entry.weight,
                      0,
                  ) / totalWeight
                : 0;
        score -= this.mismatchPenalty(expectedTitle, candidateTitle);

        if (candidate?.type && candidate.type !== "song") {
            score -= 0.25;
        }

        if (
            this.normaliseCompact(wantedTitle) ===
            this.normaliseCompact(foundTitle)
        ) {
            score += 0.08;
        }

        if (
            artistCandidates.some(
                (artistName) =>
                    this.normaliseCompact(track.artist) ===
                    this.normaliseCompact(artistName),
            )
        ) {
            score += 0.05;
        }

        return score;
    }

    private selectBestCandidate(
        track: YtMusicMatchInput,
        candidates: any[],
    ): any | null {
        const viable = candidates.filter((candidate) => !!candidate?.videoId);
        if (!viable.length) return null;

        const ranked = viable
            .map((candidate) => ({
                candidate,
                score: this.scoreCandidate(track, candidate),
            }))
            .sort((a, b) => b.score - a.score);

        const best = ranked[0];
        const second = ranked[1];
        if (!best) return null;

        if (best.score < 0.54) return null;
        if (second && best.score < 0.64 && best.score - second.score < 0.07) {
            return null;
        }

        return best.candidate;
    }

    private toMatchResult(candidate: any, fallbackTitle: string): FoundTrack {
        const artist = resolvePrimaryArtist(candidate);
        const album = this.extractCandidateAlbum(candidate);
        return {
            videoId: candidate.videoId,
            title: candidate.title || fallbackTitle,
            // Callers can check the match. The scorer weighs the artist only.
            ...(UNNAMED_YOUTUBE_ARTISTS.has(artist) ? {} : { artist }),
            ...(album && { album }),
            duration: parseDuration(candidate),
        };
    }

    /** Search filtered songs, then unfiltered songs, then the album title where available. */
    async findMatchForTrack(
        userId: string,
        artist: string,
        title: string,
        albumTitle?: string,
        duration?: number,
        isrc?: string,
    ): Promise<TrackMatch> {
        return this.matchTrack(userId, {
            artist,
            title,
            albumTitle,
            duration,
            isrc,
        });
    }

    private async matchTrack(
        userId: string,
        track: YtMusicMatchInput,
        group?: AbortController,
    ): Promise<TrackMatch> {
        // The search text has no version, but the choice between results needs it.
        const source = { ...track, artist: this.sanitizeQuery(track.artist) };
        const short = source.artist + " " + this.sanitizeQuery(track.title);
        let allServerErrors = true;
        for (const tier of ["songs", "unfiltered", "album"] as const) {
            if (group?.signal.aborted) return null;
            if (tier === "album" && !track.albumTitle) break;
            const query =
                tier === "album"
                    ? this.albumQuery(short, track.albumTitle)
                    : short;
            try {
                const result = await this.search(
                    userId,
                    query,
                    tier === "songs" ? "songs" : undefined,
                    group?.signal,
                );
                allServerErrors = false;
                const song = this.selectBestCandidate(
                    source,
                    result.results || [],
                );
                if (song) return this.toMatchResult(song, track.title);
            } catch (error) {
                if (group?.signal.aborted) return null;
                const status = getHttpErrorStatus(error);
                if (
                    (error instanceof YouTubeReadStopped &&
                        error.reason === "timeout") ||
                    !canChangeQuery(error)
                ) {
                    group?.abort();
                    logger.child("YouTubeMusic").warn("Track search stopped");
                    return null;
                }
                if (status !== undefined && (status < 500 || status >= 600))
                    allServerErrors = false;
                if (tier === "album")
                    logger
                        .child("YouTubeMusic")
                        .warn("All track search attempts failed");
            }
        }
        if (allServerErrors) group?.abort();
        return null;
    }

    // ── Browse (unauthenticated) ─────────────────────────────────

    async getCharts(
        country: string = "US",
        userId?: string,
    ): Promise<Record<string, any[]>> {
        const { data } = await this.client.get("/charts", {
            params: { country, ...(userId ? { user_id: userId } : {}) },
            timeout: 15_000,
        });
        return data;
    }

    async getMoodCategories(userId?: string): Promise<
        Array<{
            title: string;
            items: Array<{ title: string; params: string }>;
        }>
    > {
        const { data } = await this.client.get("/moods-and-genres", {
            params: userId ? { user_id: userId } : {},
            timeout: 15_000,
        });
        return data;
    }

    async getHome(
        limit: number = 6,
        userId?: string,
    ): Promise<
        Array<{
            title: string;
            contents: Array<{
                playlistId?: string;
                videoId?: string;
                browseId?: string;
                type?: string;
                title: string;
                thumbnailUrl: string | null;
                subtitle: string;
            }>;
        }>
    > {
        const { data } = await this.client.get("/home", {
            params: { limit, ...(userId ? { user_id: userId } : {}) },
            timeout: 15_000,
        });
        return data;
    }

    async getMoodPlaylists(
        params: string,
        userId?: string,
    ): Promise<
        Array<{
            playlistId: string;
            title: string;
            thumbnailUrl: string | null;
            author: string;
        }>
    > {
        const { data } = await this.client.get("/mood-playlists", {
            params: { params, ...(userId ? { user_id: userId } : {}) },
            timeout: 15_000,
        });
        return data;
    }

    async getBrowsePlaylist(
        playlistId: string,
        limit: number = 100,
        userId?: string,
    ): Promise<{
        id: string;
        title: string;
        description: string;
        trackCount: number;
        thumbnailUrl: string | null;
        tracks: Array<{
            videoId: string;
            title: string;
            artist: string;
            artists: string[];
            album: string;
            duration: number;
            thumbnailUrl: string | null;
        }>;
    }> {
        const { data } = await this.client.get(`/playlist/${playlistId}`, {
            params: { limit, ...(userId ? { user_id: userId } : {}) },
            timeout: 15_000,
        });
        return data;
    }

    /**
     * Fetch album details from the sidecar's public browse-album endpoint.
     */
    async getBrowseAlbum(browseId: string): Promise<{
        browseId: string;
        title: string;
        artist: string;
        artists: string[];
        year: string | null;
        trackCount: number;
        duration: string | null;
        type: string;
        thumbnails: Array<{ url: string; width: number; height: number }>;
        coverUrl: string | null;
        tracks: Array<{
            videoId: string;
            title: string;
            artist: string;
            artists: string[];
            trackNumber: number | null;
            duration: string | null;
            duration_seconds: number | null;
            isExplicit: boolean;
            likeStatus: string | null;
        }>;
        description: string | null;
    }> {
        const { data } = await this.client.get(`/browse-album/${browseId}`, {
            timeout: 15_000,
        });
        return data;
    }
}

export const ytMusicService = new YouTubeMusicService();
