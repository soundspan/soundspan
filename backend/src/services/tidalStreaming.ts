/**
 * TIDAL Streaming Service
 *
 * Communicates with the tidal-streamer Python sidecar for per-user
 * streaming. Each soundspan user connects their own TIDAL account via
 * device-code OAuth. Credentials are stored encrypted in UserSettings.
 * While an admin shares the download account, every request uses the
 * SHARED_TIDAL_LISTENER session instead.
 *
 * This is the streaming counterpart of tidal.ts (which handles admin
 * download operations). Mirrors the youtubeMusic.ts service pattern.
 */

import axios, { AxiosInstance } from "axios";
import type { Readable } from "node:stream";
import { requireTidalTrackId } from "./remoteProviders/streamInput";
import { compareTitles, isSameText } from "./matchTitles";
import { qualifiedTidalTitle } from "./tidalTitle";
import { readTidalStreamInfo } from "./remoteProviders/tidalStreamInfo";
import { getHttpErrorStatus, streamError } from "./remoteProviders/response";
import { BrowseCacheBusy } from "./browseResultCache";
import { isV2Envelope } from "../utils/encryptedColumns";
import http from "node:http";
import https from "node:https";
import type { z } from "zod";
import { config } from "../config";
import { canBeSameArtist } from "../utils/artistCredit";
import { asPlainObject } from "../utils/plainObject";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { decrypt, encrypt } from "../utils/encryption";
import {
    hasTidalStatus,
    pollTidalDeviceAuth,
    startTidalDeviceAuth,
} from "./tidalDeviceAuth";
import { cachedSingleflight } from "../utils/singleflight";
import {
    tidalBrowseResponses as browse,
    TidalBrowseSessionError,
} from "./tidalBrowseResponses";
import {
    encryptedGrantRevision,
    legacyGrantRevision,
} from "./providerCredentialRevision";
import {
    tidalAuthResponses,
    tidalStoredCredentials,
} from "./tidalAuthResponses";
import {
    SHARED_TIDAL_LISTENER,
    sharedTidalQuality,
    sharesTidalAccount,
    tidalSharingSelect,
} from "./tidalSharing";

const authLog = logger.child("TidalStreaming");

// Keep browse identities consistent with tidal_cache._normalize_stream_quality.
function browseQuality(input: unknown): string {
    if (typeof input !== "string") return "HIGH";
    const quality = input.trim().toUpperCase();
    if (quality === "MAX") return "HI_RES_LOSSLESS";
    return ["LOW", "HIGH", "LOSSLESS", "HI_RES_LOSSLESS"].includes(quality)
        ? quality
        : "HIGH";
}

function readStoredCredential(observed: string) {
    return tidalStoredCredentials.parse(
        JSON.parse(decrypt(observed)) as unknown,
    );
}

interface RestoreRequest {
    access_token: string;
    refresh_token: string;
    user_id: string;
    country_code: string;
    expected_user_id?: string;
    legacy_revision?: string;
}

// Imports use the listener directly. Cached routes also require the exact
// credential snapshot that was current at the start of the request.
type BrowseListener = string | { userId: string; scope: string };

async function currentListener(userId: string, observed: string) {
    const row = await prisma.userSettings.findUnique({
        where: { userId },
        select: { userId: true, tidalOAuthJson: true },
    });
    if (!row || row.userId !== userId || !row.tidalOAuthJson)
        throw new TidalBrowseSessionError(403);
    if (row.tidalOAuthJson !== observed) throw new TidalBrowseSessionError(409);
    return row.userId;
}

function envelopeRevision(userId: string, observed: string) {
    const revision = encryptedGrantRevision("tidal", userId, observed);
    if (!revision) throw new TidalBrowseSessionError(403);
    return revision;
}

async function checkedLegacyRevision(userId: string, observed: string) {
    const revision = await legacyGrantRevision("tidal", userId, observed);
    await currentListener(userId, observed);
    return revision;
}

async function restoreBinding(
    userId: string,
    observed: string,
    account?: string | null,
) {
    if (!account && !isV2Envelope(observed))
        return {
            legacy_revision: await checkedLegacyRevision(userId, observed),
        };
    const listener = await currentListener(userId, observed);
    if (account) return { expected_user_id: account };
    return { legacy_revision: envelopeRevision(listener, observed) };
}

function browseBinding(
    userId: string,
    account: string | null | undefined,
    revision: string,
) {
    // Match tidal_auth._browse_binding. A legacy user_id is only a hint.
    if (!account) return revision;
    // This internal response header is an identity comparison, not a secret.
    // Base64url transports the UTF-8 tuple safely. Never log or forward it.
    return (
        "account." +
        Buffer.from(JSON.stringify([userId, account])).toString("base64url")
    );
}

async function saveRefreshedCredential(
    userId: string,
    observed: string,
    credentials: z.infer<typeof tidalStoredCredentials>,
    reply: z.infer<typeof tidalAuthResponses.refresh>,
): Promise<boolean> {
    const updated = {
        ...credentials,
        access_token: reply.access_token,
        tidal_user_id: reply.user_id,
        user_id: reply.user_id,
        country_code: reply.country_code,
    };
    // A new login can have the same tokens but a different encrypted envelope.
    const result = await prisma.userSettings.updateMany({
        where: { userId, tidalOAuthJson: observed },
        data: { tidalOAuthJson: encrypt(JSON.stringify(updated)) },
    });
    if (result.count !== 1) {
        authLog.warn("Skipped a superseded TIDAL credential update");
        return false;
    }
    authLog.info("Saved refreshed TIDAL credentials");
    return true;
}

/** Upper bound on match text fed to sanitizeQuery (CodeQL js/polynomial-redos). */
const MAX_MATCH_QUERY_INPUT_LENGTH = 1024;

const SIDECAR_AGENT_OPTIONS = {
    keepAlive: true,
    maxSockets: 64,
    maxFreeSockets: 16,
};
const SIDE_CAR_HTTP_AGENT = new http.Agent(SIDECAR_AGENT_OPTIONS);
const SIDE_CAR_HTTPS_AGENT = new https.Agent(SIDECAR_AGENT_OPTIONS);
const AVAILABILITY_CACHE_TTL_MS = 10_000;
const ENABLED_CACHE_TTL_MS = 30_000;
const SIDECAR_TIMEOUT_MS = 30_000;

function streamTrackSegment(trackId: number): string {
    return encodeURIComponent(requireTidalTrackId(trackId));
}

function streamOptions(userId: string, quality?: string) {
    const params = new URLSearchParams({ user_id: userId });
    if (quality) params.set("quality", quality);
    return { params, allowAbsoluteUrls: false, maxRedirects: 0 };
}

// ── Types ──────────────────────────────────────────────────────────

/** Player metadata verified against the requested recording. */
export type TidalStreamInfo = ReturnType<typeof readTidalStreamInfo>;

export interface TidalMatchResult {
    id: number;
    title: string;
    artist: string;
    duration: number;
    isrc?: string;
    /** TIDAL names a remix or a live version here, not in the title. */
    version?: string;
    album?: string;
}

interface TidalMatchInput {
    artist: string;
    title: string;
    albumTitle?: string;
    duration?: number;
    isrc?: string;
}

export interface TidalTrackDetail {
    id: number;
    title: string;
    artist: string;
    artists: string[];
    duration: number;
    isrc: string | null;
    explicit: boolean;
    album: {
        id: number;
        title: string;
    };
    thumbnailUrl: string | null;
}

// ── Browse types ──────────────────────────────────────────────────

/** An item in a TIDAL shelf. */
export type TidalBrowseShelfItem = TidalBrowseShelf["contents"][number];

/** One personalized or editorial TIDAL shelf. */
export type TidalBrowseShelf = z.output<
    typeof browse.shelves
>["shelves"][number];

/** A TIDAL genre or mood link. */
export type TidalGenre = z.output<typeof browse.genres>["genres"][number];

/** One mix on the personal mixes page. */
export type TidalMixPreview = z.output<typeof browse.mixes>["mixes"][number];

/** A genre or mood playlist summary. */
export type TidalPlaylistPreview = z.output<
    typeof browse.playlists
>["playlists"][number];

/** A track in a playlist or mix. */
export type TidalBrowseTrack = TidalPlaylistDetail["tracks"][number];

/** A playlist or mix with its available tracks. */
export type TidalPlaylistDetail = z.output<typeof browse.trackList>;

// ── Service ────────────────────────────────────────────────────────

function tidalStreamError(error: unknown) {
    const safe = streamError("TIDAL", error);
    if (
        error &&
        typeof error === "object" &&
        !("response" in safe) &&
        !("code" in error && error.code === "ERR_CANCELED") &&
        ("code" in error || "request" in error)
    )
        safe.name = "TidalTransportError";
    return safe;
}

async function withStreamDeadline<T>(
    caller: AbortSignal | undefined,
    request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    caller?.throwIfAborted();
    const deadline = new AbortController();
    const active = caller
        ? AbortSignal.any([caller, deadline.signal])
        : deadline.signal;
    const timer = setTimeout(() => deadline.abort(), SIDECAR_TIMEOUT_MS);
    try {
        return await request(active);
    } catch (error) {
        const safe = tidalStreamError(error);
        if (caller?.aborted) safe.name = "AbortError";
        else if (deadline.signal.aborted) safe.name = "TidalTransportError";
        throw safe;
    } finally {
        clearTimeout(timer);
    }
}

function warnMatchFailure(
    operation: "Track match failed" | "Album match failed",
    error: unknown,
) {
    const { code } = asPlainObject(error);
    authLog.warn(operation, {
        errorClass: error instanceof Error ? error.constructor.name : "Unknown",
        code:
            typeof code === "string" && /^[A-Z0-9_]+$/.test(code)
                ? code
                : undefined,
        status: getHttpErrorStatus(error),
    });
}

class TidalStreamingService {
    private client: AxiosInstance;
    private readonly sidecarUrl: string;
    private readonly loadAvailability = cachedSingleflight(async () => {
        try {
            const res = await this.client.get("/health", { timeout: 5000 });
            return res.data?.status === "ok";
        } catch {
            return false;
        }
    }, AVAILABILITY_CACHE_TTL_MS);
    private readonly loadEnabled = cachedSingleflight(async () => {
        try {
            const settings = await prisma.systemSettings.findUnique({
                where: { id: "default" },
                select: { tidalEnabled: true },
            });
            return !!settings?.tidalEnabled;
        } catch {
            return false;
        }
    }, ENABLED_CACHE_TTL_MS);
    private static readonly UNDESIRED_MISMATCH_TERMS = [
        "karaoke",
        "tribute",
        "cover",
        "soundalike",
        "sound alike",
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
    private static readonly MATCH_BATCH_CHUNK_SIZE = 25;

    constructor() {
        this.sidecarUrl = config.tidal.sidecarUrl;

        this.client = axios.create({
            baseURL: this.sidecarUrl,
            // Requests carry credentials. Never forward them to another host.
            maxRedirects: 0,
            timeout: SIDECAR_TIMEOUT_MS,
            headers: {
                "Content-Type": "application/json",
                // Authenticate to the sidecar (F31); omitted when unset.
                ...(config.internalApiSecret
                    ? { "x-internal-secret": config.internalApiSecret }
                    : {}),
            },
            httpAgent: SIDE_CAR_HTTP_AGENT,
            httpsAgent: SIDE_CAR_HTTPS_AGENT,
        });
    }

    // ── Health / availability ──────────────────────────────────────

    /**
     * Check whether the TIDAL sidecar is reachable.
     */
    async isAvailable(): Promise<boolean> {
        return this.loadAvailability();
    }

    /**
     * Check if TIDAL streaming is enabled (admin has configured TIDAL).
     * We consider it enabled when the sidecar is healthy AND the admin
     * has `tidalEnabled` set in SystemSettings.
     */
    async isEnabled(): Promise<boolean> {
        return this.loadEnabled();
    }

    /** Read the administrator switch again on the next request. */
    clearAccessCache(): void {
        this.loadEnabled.clear();
    }

    // ── Per-user auth ──────────────────────────────────────────────

    /**
     * Check if a specific user has TIDAL credentials stored.
     */
    async getAuthStatus(
        userId: string,
    ): Promise<{ authenticated: boolean; credentialsConfigured: boolean }> {
        try {
            const userSettings = await prisma.userSettings.findUnique({
                where: { userId },
                select: { tidalOAuthJson: true },
            });
            const hasCredentials = !!userSettings?.tidalOAuthJson;
            return {
                authenticated: hasCredentials,
                credentialsConfigured: hasCredentials,
            };
        } catch {
            return { authenticated: false, credentialsConfigured: false };
        }
    }

    /**
     * Reuse an authenticated session only for the saved provider account.
     * Older sidecars and legacy hints need a verified restore instead.
     */
    async checkSidecarAuthStatus(
        userId: string,
        observed: string,
    ): Promise<boolean> {
        const { tidal_user_id: account } = readStoredCredential(observed);
        if (!account) return false;
        return this.servesAccount(userId, String(account));
    }

    /** Report whether the sidecar session for this listener holds this TIDAL account. */
    async servesAccount(userId: string, account: string): Promise<boolean> {
        const { data } = await this.client.get<unknown>(
            `/user/auth/status?user_id=${encodeURIComponent(userId)}`,
            { timeout: 5000 },
        );
        const active = tidalAuthResponses.active.safeParse(data);
        return (
            active.success &&
            active.data.user_id === userId &&
            active.data.tidal_user_id === account
        );
    }

    /**
     * Restore the exact stored value. Only this service decrypts it and
     * only a matching database row can accept a refreshed token.
     */
    async restoreOAuth(userId: string, observed: string): Promise<boolean> {
        try {
            const creds = readStoredCredential(observed);
            const reply = await this.postRestore(userId, {
                access_token: creds.access_token,
                refresh_token: creds.refresh_token,
                user_id: creds.tidal_user_id || creds.user_id || "",
                ...(await restoreBinding(
                    userId,
                    observed,
                    creds.tidal_user_id,
                )),
                country_code: creds.country_code || "US",
            });
            if (creds.tidal_user_id && reply.user_id !== creds.tidal_user_id) {
                authLog.warn(
                    "TIDAL credential restore returned a different account",
                );
                return false;
            }
            if (!reply.refreshed) return true;
            return await saveRefreshedCredential(
                userId,
                observed,
                creds,
                reply,
            );
        } catch {
            authLog.error("TIDAL credential restore failed");
            return false;
        }
    }

    private async postRestore(userId: string, credentials: RestoreRequest) {
        const res = await this.client.post<unknown>(
            `/user/auth/restore?user_id=${encodeURIComponent(userId)}`,
            credentials,
        );
        return tidalAuthResponses.restore.parse(res.data);
    }

    /**
     * Open a session for the shared account. Return null when TIDAL or the
     * sidecar rejects it, and "superseded" when a later restore replaced it.
     */
    async restoreSession(userId: string, credentials: RestoreRequest) {
        try {
            return await this.postRestore(userId, credentials);
        } catch (error) {
            if (hasTidalStatus(error, 409)) return "superseded" as const;
            // The request holds credentials. Discard the error with its details.
            authLog.error("Shared TIDAL session restore failed");
            return null;
        }
    }

    /**
     * Clear the sidecar session. A replacement needs confirmation before it
     * can store different credentials. Disconnect already revoked the row.
     */
    async clearAuth(
        userId: string,
        options?: { requireConfirmation: boolean },
    ): Promise<void> {
        try {
            const { data } = await this.client.post<unknown>(
                `/user/auth/clear?user_id=${encodeURIComponent(userId)}`,
            );
            if (
                data &&
                typeof data === "object" &&
                "success" in data &&
                data.success === true
            )
                return;
        } catch {
            // Discard provider data before reporting the failed retirement.
        }
        authLog.warn("TIDAL session clear failed");
        if (options?.requireConfirmation)
            throw new Error("TIDAL session clear failed");
    }

    // ── Device code auth flow ──────────────────────────────────────

    /**
     * Step 1 — initiate device-code OAuth.
     * Uses the same /auth/device endpoint as admin auth.
     */
    async initiateDeviceAuth() {
        return startTidalDeviceAuth(this.client);
    }

    /**
     * Step 2 — poll for token completion.
     * Returns null while still pending, or the full token data on success.
     */
    async pollDeviceAuth(deviceCode: string) {
        return pollTidalDeviceAuth(this.client, deviceCode);
    }

    // ── Search ─────────────────────────────────────────────────────

    /**
     * Search TIDAL using a user's session. A page selects a part of the results.
     */
    async search(
        userId: string,
        query: string,
        page?: { limit: number; offset: number },
    ): Promise<any> {
        const res = await this.client.post(
            `/user/search?user_id=${encodeURIComponent(userId)}`,
            { query, ...page },
        );
        return res.data;
    }

    /**
     * Batch search for gap-fill matching.
     */
    async searchBatch(
        userId: string,
        queries: Array<{ query: string; filter?: string; limit?: number }>,
    ): Promise<{ results: Array<{ query: string; results: any[] }> }> {
        const res = await this.client.post(
            `/user/search/batch?user_id=${encodeURIComponent(userId)}`,
            queries,
        );
        return res.data;
    }

    // ── Stream ─────────────────────────────────────────────────────

    /**
     * Get stream metadata (quality, codec) for a track.
     */
    async getStreamInfo(
        userId: string,
        trackId: number,
        quality?: string,
        signal?: AbortSignal,
    ): Promise<TidalStreamInfo> {
        const path = `/user/stream-info/${streamTrackSegment(trackId)}`;
        const res = await withStreamDeadline(signal, (active) =>
            this.client.get<unknown>(path, {
                ...streamOptions(userId, quality),
                signal: active,
                // Apply the same JSON ceiling as YouTube Music detail reads.
                maxContentLength: 8 * 1024 * 1024,
            }),
        );
        signal?.throwIfAborted();
        return readTidalStreamInfo(trackId, res.data);
    }

    /**
     * Get a proxied audio stream from the sidecar.
     * Returns an axios response configured for streaming.
     */
    async getStreamProxy(
        userId: string,
        trackId: number,
        quality?: string,
        rangeHeader?: string,
        signal?: AbortSignal,
    ): Promise<{
        data: Readable;
        headers: Record<string, string>;
        status: number;
    }> {
        const headers: Record<string, string> = {};
        if (rangeHeader) headers["Range"] = rangeHeader;

        const path = `/user/stream/${streamTrackSegment(trackId)}`;
        const res = await withStreamDeadline(signal, (active) =>
            this.client.get<Readable>(path, {
                ...streamOptions(userId, quality),
                responseType: "stream",
                headers,
                signal: active,
                timeout: 300000, // 5 min idle timeout for the body
            }),
        );

        return {
            data: res.data,
            headers: res.headers as Record<string, string>,
            status: res.status,
        };
    }

    // ── Track detail ─────────────────────────────────────────────

    /**
     * Fetch track metadata from the TIDAL sidecar for a single track.
     */
    async getTrack(
        userId: string,
        trackId: number,
    ): Promise<TidalTrackDetail | null> {
        try {
            const res = await this.client.get(
                `/user/track/${trackId}?user_id=${encodeURIComponent(userId)}`,
            );
            return res.data;
        } catch (err: any) {
            logger.debug(
                `[TIDAL-STREAM] getTrack failed for trackId=${trackId}:`,
                err.response?.data || err.message,
            );
            return null;
        }
    }

    // ── Match helpers ──────────────────────────────────────────────

    /**
     * Sanitize a search query (remove feat., brackets, etc.)
     */
    private sanitizeQuery(text: string): string {
        // The strip patterns below are quadratic on long inputs, and the match
        // routes take artist/title text from the request body. Truncating first
        // bounds their cost; no real artist, title, or album name is this long.
        return text
            .slice(0, MAX_MATCH_QUERY_INPUT_LENGTH)
            .replace(/\s*\(feat\.?.*?\)/gi, "")
            .replace(/\s*\[.*?\]/g, "")
            .replace(
                /\s*-\s*(remaster|deluxe|bonus|expanded|anniversary).*/gi,
                "",
            )
            .trim();
    }

    private normaliseLoose(text: string): string {
        return this.sanitizeQuery(text || "")
            .toLowerCase()
            .normalize("NFKD")
            .replace(/[\u0300-\u036f]/g, "")
            .normalize("NFC")
            .replace(/['\u2019]/g, "")
            .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
            .replace(/\s+/g, " ")
            .trim();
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

    private mismatchPenalty(
        expectedTitle: string,
        candidateTitle: string,
    ): number {
        let penalty = 0;

        for (const term of TidalStreamingService.UNDESIRED_MISMATCH_TERMS) {
            if (
                !this.hasTerm(expectedTitle, term) &&
                this.hasTerm(candidateTitle, term)
            ) {
                penalty += 0.3;
            }
        }

        for (const term of TidalStreamingService.VERSION_MISMATCH_TERMS) {
            if (
                !this.hasTerm(expectedTitle, term) &&
                this.hasTerm(candidateTitle, term)
            ) {
                penalty += 0.08;
            }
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
        if (diff <= 2) return 1;
        if (diff <= 5) return 0.92;
        if (diff <= 10) return 0.75;
        if (diff <= 20) return 0.45;
        if (diff <= 35) return 0.2;
        return 0;
    }

    private normaliseIsrc(isrc?: string): string | null {
        if (!isrc) return null;
        const compact = isrc.toUpperCase().replace(/[^A-Z0-9]/g, "");
        return compact.length >= 8 ? compact : null;
    }

    private scoreCandidate(track: TidalMatchInput, candidate: any): number {
        const titles = compareTitles(track.title, candidate?.title || "");
        // The whole text keeps a live recording from filling in for the song.
        const titleScore = this.textSimilarity(
            titles.wantedText,
            titles.foundText,
        );
        const artistScore = this.textSimilarity(
            track.artist,
            candidate?.artist || "",
        );
        const albumScore =
            track.albumTitle && candidate?.album?.title
                ? this.textSimilarity(track.albumTitle, candidate.album.title)
                : null;
        const durationScore = this.durationSimilarity(
            track.duration,
            candidate?.duration,
        );

        const weightedSignals: Array<{ score: number; weight: number }> = [
            { score: titleScore, weight: 0.58 },
            { score: artistScore, weight: 0.32 },
        ];
        if (albumScore !== null)
            weightedSignals.push({ score: albumScore, weight: 0.08 });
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
        score -= this.mismatchPenalty(titles.wantedText, titles.foundText);
        if (titles.isOtherVersion) score -= 0.08;

        const expectedIsrc = this.normaliseIsrc(track.isrc);
        const candidateIsrc = this.normaliseIsrc(candidate?.isrc);
        if (expectedIsrc && candidateIsrc) {
            score += expectedIsrc === candidateIsrc ? 0.35 : -0.2;
        }

        if (titles.isSame) score += 0.08;

        if (isSameText(track.artist, candidate?.artist || "")) score += 0.06;

        return score;
    }

    private isPossibleArtist(track: TidalMatchInput, candidate: any): boolean {
        const artists = [candidate?.artist, candidate?.artists].flat();
        return canBeSameArtist(
            {
                artist: track.artist,
                titles: [track.title],
                duration: this.normaliseDurationSeconds(track.duration),
                isrc: track.isrc,
            },
            {
                artist: artists.filter((name) => typeof name === "string"),
                titles: [String(candidate?.title ?? "")],
                duration: this.normaliseDurationSeconds(candidate?.duration),
                isrc: candidate?.isrc,
            },
        );
    }

    /**
     * Choose the best result. `credited` is the track with its artist as
     * written, because the search text drops guests.
     */
    private selectBestCandidate(
        track: TidalMatchInput,
        found: any[],
        credited: TidalMatchInput = track,
    ): any | null {
        const candidates = found.filter((candidate) =>
            this.isPossibleArtist(credited, candidate),
        );
        if (!candidates.length) return null;

        // Scoring drops square brackets, which can name a version.
        // Request text has no limit of its own, so limit it before the pattern.
        const withRoundBrackets = (title: string) =>
            title
                .slice(0, MAX_MATCH_QUERY_INPUT_LENGTH)
                .replace(/\[([^\[\]]*)\]/g, "($1)");
        const wanted = { ...track, title: withRoundBrackets(track.title) };
        const ranked = candidates
            .map((candidate) => ({
                candidate,
                score: this.scoreCandidate(wanted, {
                    ...candidate,
                    title: withRoundBrackets(
                        qualifiedTidalTitle(
                            String(candidate?.title ?? ""),
                            candidate?.version,
                        ),
                    ),
                }),
            }))
            .sort((a, b) => b.score - a.score);

        const best = ranked[0];
        const second = ranked[1];
        if (!best) return null;

        // Avoid forcing questionable matches when ranking is weak/ambiguous.
        if (best.score < 0.54) return null;
        if (second && best.score < 0.64 && best.score - second.score < 0.07) {
            return null;
        }

        return best.candidate;
    }

    private toMatchResult(match: any): TidalMatchResult {
        return {
            id: match.id,
            title: match.title,
            artist: match.artist,
            duration: match.duration,
            isrc: match.isrc,
            ...(match.version && { version: String(match.version) }),
            ...(match.album?.title && { album: String(match.album.title) }),
        };
    }

    private async searchBatchChunked(
        userId: string,
        queries: Array<{ query: string; limit: number }>,
    ): Promise<Array<{ query: string; results: any[] }>> {
        const results: Array<{ query: string; results: any[] }> = [];
        for (
            let start = 0;
            start < queries.length;
            start += TidalStreamingService.MATCH_BATCH_CHUNK_SIZE
        ) {
            const chunk = queries.slice(
                start,
                start + TidalStreamingService.MATCH_BATCH_CHUNK_SIZE,
            );
            const response = await this.searchBatch(userId, chunk);
            results.push(...response.results);
        }
        return results;
    }

    /**
     * Find a TIDAL match for a single track.
     */
    async findMatchForTrack(
        userId: string,
        artist: string,
        title: string,
        albumTitle?: string,
        duration?: number,
        isrc?: string,
        onFailure?: (error: unknown) => Promise<void>,
    ): Promise<TidalMatchResult | null> {
        try {
            const cleanArtist = this.sanitizeQuery(artist);
            const cleanTitle = this.sanitizeQuery(title);
            const query = `${cleanArtist} ${cleanTitle}`;

            const results = await this.search(userId, query);
            if (!results?.tracks?.length) return null;
            // The search text has no version, but the choice needs it.
            const source = { artist, title, albumTitle, duration, isrc };
            const match = this.selectBestCandidate(
                { ...source, artist: cleanArtist },
                results.tracks,
                source,
            );
            return match ? this.toMatchResult(match) : null;
        } catch (err) {
            warnMatchFailure("Track match failed", err);
            await onFailure?.(err);
            return null;
        }
    }

    /**
     * Batch-match multiple tracks against TIDAL.
     * Uses searchBatch in sequential chunks of at most 25 queries for performance.
     */
    async findMatchesForAlbum(
        userId: string,
        tracks: TidalMatchInput[],
        onFailure?: (error: unknown) => Promise<void>,
    ): Promise<Array<TidalMatchResult | null>> {
        try {
            const queries = tracks.map((t) => ({
                query: `${this.sanitizeQuery(t.artist)} ${this.sanitizeQuery(t.title)}`,
                limit: 8,
            }));

            const results = await this.searchBatchChunked(userId, queries);
            return results.map((r, idx) => {
                const sourceTrack = tracks[idx];
                const candidates = r?.results || [];
                if (!sourceTrack || !candidates.length) return null;

                const match = this.selectBestCandidate(sourceTrack, candidates);
                return match ? this.toMatchResult(match) : null;
            });
        } catch (err) {
            warnMatchFailure("Album match failed", err);
            await onFailure?.(err);
            return tracks.map(() => null);
        }
    }

    // ── User quality preference ────────────────────────────────────

    private qualityCache = new Map<
        string,
        { quality: string; shared: boolean; expiresAt: number }
    >();
    private static readonly QUALITY_CACHE_TTL_MS =
        config.nodeEnv === "test" ? 0 : 60_000;

    /** Read the TIDAL tier. The shared session follows the listener's Playback quality. */
    async getUserPreferredQuality(
        userId: string,
        listener = userId,
    ): Promise<string> {
        const shared = listener === SHARED_TIDAL_LISTENER;
        try {
            const cached = this.qualityCache.get(userId);
            if (cached?.shared === shared && cached.expiresAt > Date.now()) {
                return cached.quality;
            }
            const quality = await this.loadPreferredQuality(userId, shared);
            if (TidalStreamingService.QUALITY_CACHE_TTL_MS > 0) {
                this.qualityCache.set(userId, {
                    quality,
                    shared,
                    expiresAt:
                        Date.now() + TidalStreamingService.QUALITY_CACHE_TTL_MS,
                });
            }
            return quality;
        } catch {
            return "HIGH";
        }
    }

    private async loadPreferredQuality(userId: string, shared: boolean) {
        if (shared) {
            const settings = await prisma.userSettings.findUnique({
                where: { userId },
                select: { playbackQuality: true },
            });
            return sharedTidalQuality(settings?.playbackQuality);
        }
        const settings = await prisma.userSettings.findUnique({
            where: { userId },
            select: { tidalStreamingQuality: true },
        });
        return settings?.tidalStreamingQuality || "HIGH";
    }

    /**
     * Clear the cached quality preference for a user (e.g. after settings update).
     */
    clearUserQualityCache(userId: string): void {
        this.qualityCache.delete(userId);
    }

    // ── Browse (proxy to sidecar tidalapi endpoints) ─────────────

    private browseState(userId: string) {
        return userId === SHARED_TIDAL_LISTENER
            ? this.sharedBrowseState()
            : this.personalBrowseState(userId);
    }

    /** Read the credential and its matching quality in one snapshot, including on hits. */
    private async personalBrowseState(userId: string) {
        try {
            const settings = await prisma.userSettings.findUnique({
                where: { userId },
                select: {
                    userId: true,
                    tidalOAuthJson: true,
                    tidalStreamingQuality: true,
                },
            });
            if (!settings || settings.userId !== userId) return null;
            const saved = settings.tidalOAuthJson;
            if (typeof saved !== "string" || !saved.trim()) return null;
            const { tidal_user_id: account } = readStoredCredential(saved);
            const revision = isV2Envelope(saved)
                ? envelopeRevision(settings.userId, saved)
                : await checkedLegacyRevision(settings.userId, saved);
            return {
                scope: revision,
                binding: browseBinding(settings.userId, account, revision),
                quality: browseQuality(settings.tidalStreamingQuality),
            };
        } catch (error) {
            if (
                error instanceof BrowseCacheBusy ||
                error instanceof TidalBrowseSessionError
            )
                throw error;
            authLog.warn("TIDAL browse connection unavailable");
            return null;
        }
    }

    /** Read the mode and the admin connection in one snapshot, including on hits. */
    private async sharedBrowseState() {
        const settings = await prisma.systemSettings.findUnique({
            where: { id: "default" },
            select: {
                ...tidalSharingSelect,
                tidalUserId: true,
                tidalRefreshToken: true,
            },
        });
        const { tidalUserId: account, tidalRefreshToken } = settings ?? {};
        if (!sharesTidalAccount(settings) || !account || !tidalRefreshToken)
            return null;
        // Only an admin sign-in replaces this envelope. Token renewals keep it.
        const scope = encryptedGrantRevision(
            "tidal",
            SHARED_TIDAL_LISTENER,
            tidalRefreshToken,
        );
        if (!scope) return null;
        return {
            scope,
            binding: browseBinding(SHARED_TIDAL_LISTENER, account, scope),
        };
    }

    private async sharedBrowseContext(userId: string) {
        const state = await this.sharedBrowseState();
        if (!state) return null;
        return {
            listener: SHARED_TIDAL_LISTENER,
            scope: state.scope,
            quality: await this.getUserPreferredQuality(
                userId,
                SHARED_TIDAL_LISTENER,
            ),
        };
    }

    /** Identify the session's cache partition without retaining the stored credential. */
    async getBrowseContext(userId: string, listener = userId) {
        if (listener === SHARED_TIDAL_LISTENER)
            return this.sharedBrowseContext(userId);
        const state = await this.personalBrowseState(userId);
        if (!state) return null;
        return {
            listener: userId,
            scope: state.scope,
            quality: state.quality,
        };
    }

    private async verifyBrowseReply(
        listener: BrowseListener,
        binding: unknown,
    ) {
        const userId =
            typeof listener === "string" ? listener : listener.userId;
        const state = await this.browseState(userId);
        if (!state) throw new TidalBrowseSessionError(403);
        if (typeof listener !== "string" && state.scope !== listener.scope)
            throw new TidalBrowseSessionError(409);
        if (binding !== state.binding) throw new TidalBrowseSessionError(409);
    }

    private async readBrowse<T>(
        listener: BrowseListener,
        url: string,
        schema: z.ZodType<T>,
    ): Promise<T> {
        const response = await this.client.get<unknown>(url, {
            timeout: 15_000,
        });
        await this.verifyBrowseReply(
            listener,
            response.headers?.["x-soundspan-tidal-binding"],
        );
        const parsed = schema.safeParse(response.data);
        if (!parsed.success) throw new Error("Invalid TIDAL browse response");
        return parsed.data;
    }

    private browseParams(
        listener: BrowseListener,
        quality: string,
        extra?: Record<string, string>,
    ): string {
        const params = new URLSearchParams({
            user_id: typeof listener === "string" ? listener : listener.userId,
            quality,
        });
        if (extra) {
            for (const [k, v] of Object.entries(extra)) params.set(k, v);
        }
        return params.toString();
    }

    /**
     * Get personalized home page shelves.
     */
    async getHomeShelves(
        listener: BrowseListener,
        quality: string,
    ): Promise<TidalBrowseShelf[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/home?${this.browseParams(listener, quality)}`,
            browse.shelves,
        );
        return reply.shelves;
    }

    /**
     * Get editorial/explore shelves.
     */
    async getExploreShelves(
        listener: BrowseListener,
        quality: string,
    ): Promise<TidalBrowseShelf[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/explore?${this.browseParams(listener, quality)}`,
            browse.shelves,
        );
        return reply.shelves;
    }

    /**
     * Get genre categories.
     */
    async getGenres(
        listener: BrowseListener,
        quality: string,
    ): Promise<TidalGenre[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/genres?${this.browseParams(listener, quality)}`,
            browse.genres,
        );
        return reply.genres;
    }

    /**
     * Get mood categories.
     */
    async getMoods(
        listener: BrowseListener,
        quality: string,
    ): Promise<TidalGenre[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/moods?${this.browseParams(listener, quality)}`,
            browse.moods,
        );
        return reply.moods;
    }

    /**
     * Get personal mixes (daily discovery, etc.).
     */
    async getMixes(
        listener: BrowseListener,
        quality: string,
    ): Promise<TidalMixPreview[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/mixes?${this.browseParams(listener, quality)}`,
            browse.mixes,
        );
        return reply.mixes;
    }

    /**
     * Get playlists for a specific genre/mood path.
     */
    async getGenrePlaylists(
        listener: BrowseListener,
        path: string,
        quality: string,
    ): Promise<TidalPlaylistPreview[]> {
        const reply = await this.readBrowse(
            listener,
            `/user/browse/genre-playlists?${this.browseParams(listener, quality, { path })}`,
            browse.playlists,
        );
        return reply.playlists;
    }

    /**
     * Get a browse playlist with tracks.
     */
    async getBrowsePlaylist(
        listener: BrowseListener,
        playlistId: string,
        quality: string,
        limit?: number,
    ): Promise<TidalPlaylistDetail> {
        const extra: Record<string, string> = {};
        if (limit !== undefined) extra.limit = String(limit);
        return this.readBrowse(
            listener,
            `/user/browse/playlist/${encodeURIComponent(playlistId)}?${this.browseParams(listener, quality, extra)}`,
            browse.trackList,
        );
    }

    /**
     * Get a public browse playlist with tracks (no user auth required).
     */
    async getPublicBrowsePlaylist(
        playlistId: string,
        quality: string,
        limit?: number,
    ): Promise<TidalPlaylistDetail> {
        const params = new URLSearchParams();
        params.set("quality", quality);
        if (limit !== undefined) {
            params.set("limit", String(limit));
        }
        const res = await this.client.get(
            `/browse/playlist/${encodeURIComponent(playlistId)}?${params.toString()}`,
            { timeout: 15000 },
        );
        return res.data;
    }

    /**
     * Get a browse mix with tracks.
     */
    async getBrowseMix(
        listener: BrowseListener,
        mixId: string,
        quality: string,
    ): Promise<TidalPlaylistDetail> {
        return this.readBrowse(
            listener,
            `/user/browse/mix/${encodeURIComponent(mixId)}?${this.browseParams(listener, quality)}`,
            browse.trackList,
        );
    }
}

// ── Singleton ──────────────────────────────────────────────────────

export const tidalStreamingService = new TidalStreamingService();
