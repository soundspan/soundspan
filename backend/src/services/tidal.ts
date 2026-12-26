/**
 * TIDAL Download Service
 *
 * Communicates with the tidal-streamer Python sidecar (FastAPI)
 * to authenticate, search, and download tracks/albums from TIDAL.
 *
 * Auth tokens are persisted in SystemSettings (encrypted at rest).
 */

import axios, { AxiosInstance } from "axios";
import type { z } from "zod";
import { config } from "../config";
import { logger } from "../utils/logger";
import { getSystemSettings } from "../utils/systemSettings";
import { prisma } from "../utils/db";
import { encrypt, decrypt } from "../utils/encryption";
import { isV2Envelope } from "../utils/encryptedColumns";
import {
    hasTidalStatus,
    pollTidalDeviceAuth,
    startTidalDeviceAuth,
} from "./tidalDeviceAuth";
import { tidalAuthResponses } from "./tidalAuthResponses";
import {
    readSavedSong,
    readTrackDownload,
    savedSongError,
} from "./download/tidalTrackTransfer";
import type { SongFile } from "./songDownload/songFile";
import { type AlbumMatchRequest, pickBestAlbumMatch } from "./albumMatchPolicy";
import {
    type AlbumReleaseKind,
    readAlbumReleaseKind,
} from "./albumReleaseKind";
import { buildAlbumSearchQueries } from "./albumSearchQueries";

const tidalLogger = logger.child("TidalService");

interface TidalCredentials {
    accessToken: string;
    refreshToken: string;
    userId: string;
    countryCode: string;
    quality: string;
    fileTemplate: string;
    source: {
        tidalAccessToken: string;
        tidalRefreshToken: string;
        tidalUserId: string | null;
        tidalCountryCode: string | null;
    };
}

type RefreshedToken = Pick<
    z.output<typeof tidalAuthResponses.refresh>,
    "access_token" | "user_id" | "country_code"
>;

function sameSnapshot(
    a: TidalCredentials["source"],
    b: TidalCredentials["source"],
): boolean {
    return (
        a.tidalAccessToken === b.tidalAccessToken &&
        a.tidalRefreshToken === b.tidalRefreshToken &&
        a.tidalUserId === b.tidalUserId &&
        a.tidalCountryCode === b.tidalCountryCode
    );
}

function canReplay(
    previous: TidalCredentials,
    next: TidalCredentials,
    committedEnvelope: string | null,
): boolean {
    if (previous.userId && previous.userId !== next.userId) return false;
    if (previous.refreshToken !== next.refreshToken) return false;
    // A new interactive sign-in rotates even an unchanged refresh token's envelope.
    const expected = committedEnvelope ?? previous.source.tidalRefreshToken;
    if (expected !== next.source.tidalRefreshToken) return false;
    return (
        committedEnvelope !== null || previous.accessToken !== next.accessToken
    );
}

function requireSameAccount(expected: string, actual: string): void {
    if (expected && expected !== actual) {
        throw new Error("TIDAL account changed");
    }
}

// ── Types ──────────────────────────────────────────────────────────

export interface TidalDeviceAuth {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
}

export interface TidalAuthTokens {
    access_token: string;
    refresh_token: string;
    token_type: string;
    expires_in: number;
    user_id: string;
    country_code: string;
    username?: string;
}

export interface TidalTrackResult {
    id: number;
    title: string;
    artist: string;
    album: { id: number; title: string };
    duration: number;
    quality: string;
    isrc: string;
    explicit: boolean;
}

export interface TidalAlbumResult {
    id: number;
    title: string;
    artist: string;
    numberOfTracks: number;
    releaseDate: string | null;
    type: string;
    quality: string;
    cover: string | null;
}

export interface TidalSearchResults {
    tracks: TidalTrackResult[];
    albums: TidalAlbumResult[];
    artists: Array<{ id: number; name: string; picture: string | null }>;
}

export interface TidalDownloadResult {
    track_id: number;
    title: string;
    artist: string;
    album: string;
    quality: string;
    file_path: string;
    relative_path: string;
    file_size: number;
}

export interface TidalAlbumDownloadResult {
    album_id: number;
    album_title: string;
    artist: string;
    total_tracks: number;
    downloaded: number;
    failed: number;
    tracks: TidalDownloadResult[];
    errors: Array<{ track_id: number; title: string; error: string }>;
}

interface TidalAlbumSearchAttempt {
    match: TidalAlbumResult | null;
    candidateCount: number;
}

// ── Service ────────────────────────────────────────────────────────

class TidalService {
    private client: AxiosInstance;
    private readonly sidecarUrl: string;

    constructor() {
        this.sidecarUrl = config.tidal.sidecarUrl;

        this.client = axios.create({
            baseURL: this.sidecarUrl,
            maxRedirects: 0,
            timeout: 300000, // 5 min — album downloads can be slow
            headers: {
                "Content-Type": "application/json",
                // Authenticate to the sidecar (F31); omitted when unset.
                ...(config.internalApiSecret
                    ? { "x-internal-secret": config.internalApiSecret }
                    : {}),
            },
        });
    }

    // ── Health / availability ──────────────────────────────────────

    /**
     * Check whether the TIDAL sidecar container is reachable.
     */
    async isSidecarHealthy(): Promise<boolean> {
        try {
            const res = await this.client.get("/health", { timeout: 5000 });
            return res.data?.status === "ok";
        } catch {
            return false;
        }
    }

    /**
     * TIDAL is "enabled" when the user has turned on the feature
     * AND valid tokens are stored.
     */
    async isEnabled(): Promise<boolean> {
        try {
            const settings = await getSystemSettings();
            return !!(
                settings?.tidalEnabled &&
                settings?.tidalAccessToken &&
                settings?.tidalRefreshToken
            );
        } catch {
            return false;
        }
    }

    /**
     * TIDAL is "available" when enabled AND the sidecar is healthy.
     */
    async isAvailable(): Promise<boolean> {
        const enabled = await this.isEnabled();
        if (!enabled) return false;
        return this.isSidecarHealthy();
    }

    // ── Token helpers ──────────────────────────────────────────────

    /**
     * Build per-request credential headers for the sidecar.
     * Tokens travel in Authorization (never the URL) so they can't leak
     * into access logs or proxies.
     */
    private buildCredentialHeaders(creds: {
        accessToken: string;
        userId: string;
        countryCode: string;
    }): Record<string, string> {
        return {
            Authorization: `Bearer ${creds.accessToken}`,
            "x-tidal-user-id": creds.userId,
            "x-tidal-country-code": creds.countryCode,
        };
    }

    /**
     * Read and decrypt credentials from SystemSettings. In fail-closed mode,
     * decryption failure leaves Tidal unconfigured instead of using stored
     * ciphertext as bearer tokens.
     */
    private async getCredentials(): Promise<TidalCredentials | null> {
        try {
            const settings = await prisma.systemSettings.findUnique({
                where: { id: "default" },
            });
            if (!settings?.tidalAccessToken || !settings?.tidalRefreshToken)
                return null;

            let accessToken: string;
            let refreshToken: string;
            try {
                accessToken = decrypt(settings.tidalAccessToken);
                refreshToken = decrypt(settings.tidalRefreshToken);
                if (!accessToken || !refreshToken) {
                    throw new Error(
                        "Tidal credential decryption returned empty",
                    );
                }
            } catch {
                if (config.settingsDecryptFailClosed) {
                    tidalLogger.error("Credential decryption failed closed");
                    return null;
                }
                accessToken = settings.tidalAccessToken;
                refreshToken = settings.tidalRefreshToken;
            }

            return {
                accessToken,
                refreshToken,
                source: {
                    tidalAccessToken: settings.tidalAccessToken,
                    tidalRefreshToken: settings.tidalRefreshToken,
                    tidalCountryCode: settings.tidalCountryCode ?? null,
                    tidalUserId: settings.tidalUserId ?? null,
                },
                userId: settings.tidalUserId || "",
                countryCode: settings.tidalCountryCode || "US",
                quality: settings.tidalQuality || "HIGH",
                fileTemplate:
                    settings.tidalFileTemplate ||
                    "{album.artist}/{album.title}/{item.number:02d}. {item.title}",
            };
        } catch {
            tidalLogger.error("Failed to read credentials");
            return null;
        }
    }

    /**
     * Persist new tokens (encrypted) to SystemSettings.
     */
    async saveTokens(tokens: {
        accessToken: string;
        refreshToken: string;
        userId: string;
        countryCode: string;
    }): Promise<void> {
        await prisma.systemSettings.update({
            where: { id: "default" },
            data: {
                tidalAccessToken: encrypt(tokens.accessToken),
                tidalRefreshToken: encrypt(tokens.refreshToken),
                tidalUserId: tokens.userId,
                tidalCountryCode: tokens.countryCode,
            },
        });
        tidalLogger.debug("Tokens saved");
    }

    /** Refresh the configured download account only if its credentials still match. */
    async refreshAccessToken(): Promise<boolean> {
        return (await this.refreshCredentials()) !== null;
    }

    /** Return the exact refresh token envelope committed by this attempt. */
    private async refreshCredentials(
        expected?: TidalCredentials["source"],
    ): Promise<string | null> {
        const creds = await this.getCredentials();
        if (!creds) return null;
        if (expected && !sameSnapshot(expected, creds.source)) return null;

        try {
            const res = await this.client.post<unknown>("/auth/refresh", {
                refresh_token: creds.refreshToken,
            });
            const token = tidalAuthResponses.refresh.parse(res.data);
            requireSameAccount(creds.userId, token.user_id);
            return await this.commitRefresh(creds, token);
        } catch {
            tidalLogger.error("Token refresh failed");
            return null;
        }
    }

    /** Save a renewed access token only while the credentials it came from are current. */
    private async commitRefresh(
        creds: TidalCredentials,
        token: RefreshedToken,
    ): Promise<string | null> {
        const stored = creds.source.tidalRefreshToken;
        const envelope = isV2Envelope(stored)
            ? stored
            : encrypt(creds.refreshToken);
        const updated = await prisma.systemSettings.updateMany({
            where: { id: "default", ...creds.source },
            data: {
                tidalAccessToken: encrypt(token.access_token),
                ...(envelope !== stored && { tidalRefreshToken: envelope }),
                tidalUserId: token.user_id,
                tidalCountryCode: token.country_code,
            },
        });
        return updated.count === 1 ? envelope : null;
    }

    // ── Shared listener playback ───────────────────────────────────

    /**
     * Read the account for the shared listener session. Pass it only to the
     * sidecar. An older row gets its account ID and envelope from one refresh.
     */
    async getSharedAccount(): Promise<TidalCredentials | null> {
        const creds = await this.getCredentials();
        if (!creds) return null;
        if (creds.userId && isV2Envelope(creds.source.tidalRefreshToken))
            return creds;
        if (!(await this.refreshCredentials(creds.source))) return null;
        return this.getCredentials();
    }

    /**
     * Save a token that the sidecar renewed for the shared session. A download
     * or a new sign-in can save first. Their token stays in that case.
     */
    async saveSharedRefresh(
        creds: TidalCredentials,
        token: RefreshedToken,
    ): Promise<void> {
        await this.commitRefresh(creds, token);
    }

    // ── Auth flow ──────────────────────────────────────────────────

    /**
     * Step 1 — Initiate device auth. Returns a verification URL the
     * user must visit to authorize soundspan.
     */
    async initiateDeviceAuth(): Promise<TidalDeviceAuth> {
        return startTidalDeviceAuth(this.client);
    }

    /** Exchange the code or report whether a pending sign-in needs a longer interval. */
    async pollDeviceAuth(
        deviceCode: string,
    ): Promise<TidalAuthTokens | null | "slow_down"> {
        return pollTidalDeviceAuth(this.client, deviceCode);
    }

    /**
     * Verify that the stored session is still valid.
     */
    async verifySession(): Promise<{
        valid: boolean;
        userId?: string;
        countryCode?: string;
    }> {
        try {
            const session = await this.requestWithSingleRefresh(
                async (creds) => {
                    const res = await this.client.post<unknown>(
                        "/auth/session",
                        {
                            access_token: creds.accessToken,
                            user_id: creds.userId,
                            country_code: creds.countryCode,
                        },
                    );
                    const account = tidalAuthResponses.session.parse(res.data);
                    requireSameAccount(creds.userId, account.user_id);
                    return account;
                },
            );
            return {
                valid: true,
                userId: session.user_id,
                countryCode: session.country_code,
            };
        } catch {
            return { valid: false };
        }
    }

    // ── Search ─────────────────────────────────────────────────────

    /** Search the catalog with at most one retry on the same account. */
    async search(query: string): Promise<TidalSearchResults> {
        return this.requestWithSingleRefresh(async (creds) => {
            const res = await this.client.post(
                "/search",
                { query },
                { headers: this.buildCredentialHeaders(creds) },
            );
            return res.data;
        });
    }

    // ── Download ───────────────────────────────────────────────────

    /**
     * Search TIDAL for an album by artist, album title and, when known, kind.
     * Returns the best-matching album ID, or null if not found.
     */
    async findAlbum(
        artistName: string,
        albumTitle: string,
        releaseKind: AlbumReleaseKind | null = null,
    ): Promise<{
        albumId: number;
        title: string;
        artist: string;
        numberOfTracks: number;
    } | null> {
        try {
            const queries = buildAlbumSearchQueries(artistName, albumTitle);
            let candidateCount = 0;
            for (const query of queries) {
                const attempt = await this.findAlbumForQuery(query, {
                    artistName,
                    albumTitle,
                    releaseKind,
                });
                candidateCount += attempt.candidateCount;
                if (attempt.match) {
                    return {
                        albumId: attempt.match.id,
                        title: attempt.match.title,
                        artist: attempt.match.artist,
                        numberOfTracks: attempt.match.numberOfTracks,
                    };
                }
            }
            tidalLogger.debug("No acceptable album match found", {
                artistName,
                albumTitle,
                releaseKind,
                candidateCount,
                queryCount: queries.length,
            });
            return null;
        } catch {
            tidalLogger.error("Album search failed");
            return null;
        }
    }

    private async findAlbumForQuery(
        query: string,
        request: AlbumMatchRequest,
    ): Promise<TidalAlbumSearchAttempt> {
        const results = await this.search(query);
        const albums = results.albums ?? [];
        const match = pickBestAlbumMatch(request, albums, (album) => ({
            artistName: album.artist,
            albumTitle: album.title,
            releaseKind: readAlbumReleaseKind(album.type),
        }));
        return { match, candidateCount: albums.length };
    }

    /**
     * Download a single track directly to /music, using the user's configured
     * file template. It keeps an existing file. It also works on filesystems
     * without a safe way to publish, so only an admin's download may use it.
     */
    async downloadTrack(trackId: number): Promise<SongFile> {
        return this.requestWithSingleRefresh(async (creds) => {
            const res = await this.postTrackDownload(
                "/download/track",
                trackId,
                creds,
            );
            return readTrackDownload(res.data);
        });
    }

    /**
     * Save a song to /music without ever modifying, replacing or deleting a
     * file that is already there. Throws TidalTrackRefusedError when a retry
     * cannot succeed and OutdatedSidecarError when the sidecar cannot keep this
     * promise.
     */
    async saveSong(
        trackId: number,
        { requireLossless }: { requireLossless: boolean },
    ): Promise<SongFile> {
        try {
            return await this.requestWithSingleRefresh(async (creds) => {
                const res = await this.postTrackDownload(
                    "/download/song",
                    trackId,
                    creds,
                    { require_lossless: requireLossless },
                );
                return readSavedSong(res.data);
            });
        } catch (error) {
            throw savedSongError(error);
        }
    }

    private postTrackDownload(
        path: "/download/track" | "/download/song",
        trackId: number,
        creds: TidalCredentials,
        options: { require_lossless?: boolean } = {},
    ) {
        return this.client.post<unknown>(
            path,
            {
                track_id: trackId,
                quality: creds.quality,
                output_template: creds.fileTemplate,
                ...options,
            },
            { headers: this.buildCredentialHeaders(creds) },
        );
    }

    /**
     * Download an entire album directly to /music.
     */
    async downloadAlbum(albumId: number): Promise<TidalAlbumDownloadResult> {
        return this.requestWithSingleRefresh((creds) =>
            this.downloadAlbumOnce(albumId, creds),
        );
    }

    private async downloadAlbumOnce(
        albumId: number,
        creds: TidalCredentials,
    ): Promise<TidalAlbumDownloadResult> {
        const res = await this.client.post(
            "/download/album",
            {
                album_id: albumId,
                quality: creds.quality,
                output_template: creds.fileTemplate,
            },
            { headers: this.buildCredentialHeaders(creds) },
        );
        return res.data;
    }

    private async requestWithSingleRefresh<T>(
        request: (creds: TidalCredentials) => Promise<T>,
    ): Promise<T> {
        const creds = await this.getCredentials();
        if (!creds) throw new Error("TIDAL not authenticated");
        try {
            return await request(creds);
        } catch (error) {
            if (!hasTidalStatus(error, 401)) throw error;
            const committedEnvelope = await this.refreshCredentials(
                creds.source,
            );
            const retry = await this.getCredentials();
            if (!retry || !canReplay(creds, retry, committedEnvelope))
                throw error;
            return request(retry);
        }
    }
}

// ── Singleton ──────────────────────────────────────────────────────

export const tidalService = new TidalService();
