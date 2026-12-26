/**
 * Direct Soulseek integration using slsk-client
 * Replaces the SLSKD Docker container with native Node.js connection
 */

import type { SlskClient } from "slsk-client";
import path from "path";
import { mkdir } from "fs/promises";
import { getSystemSettings } from "../utils/systemSettings";
import { getRuntimeDrainSignal } from "../utils/runtimeLifecycle";
import { sessionLog } from "../utils/playlistLogger";
import { logger } from "../utils/logger";
import { safeResolvePath } from "../utils/safeResolvePath";
import { recordSoulseekAlbumFolderDecision } from "../metrics";
import {
    downloadAlbumBatch,
    type AlbumBatchDownloadResult,
    type AlbumBatchSearch,
    type AlbumBatchTrack,
    type AlbumFolderDecision,
} from "./soulseek/albumFolderDownload";
import {
    createSoulseekClient,
    loginSoulseekClient,
    normalizeSearchResults,
    SOULSEEK_LOGIN_TIMEOUT_MS,
    waitForSoulseek,
    type SearchResult,
} from "./soulseek/slskSession";
import { categorizeDownloadError } from "./soulseek/downloadErrorCategory";
import { normalizeSoulseekTrackTitle } from "./soulseek/trackTitleNormalization";
import { normalizeSoulseekSearchTerm } from "./soulseek/searchTermNormalization";
import { validateTrackBatch } from "./trackBatch";
import { searchAlbumBatch } from "./soulseek/batchSearch";
import { publishDownload } from "./soulseek/publishDownload";
import {
    batchPartialPath,
    removePartialFile,
    runTrackTransfer,
} from "./soulseek/trackTransfer";

export type { SearchResult } from "./soulseek/slskSession";

const log = logger.child("Soulseek");

/** Ranked peer file offered to single-track and album downloads. */
export interface TrackMatch {
    username: string;
    filename: string;
    fullPath: string;
    size: number;
    bitRate?: number;
    quality: string;
    score: number;
    slots?: boolean;
    speed?: number;
}

/** Ranked search matches in retry order for a single requested track. */
export interface SearchTrackResult {
    found: boolean;
    bestMatch: TrackMatch | null;
    allMatches: TrackMatch[]; // All ranked matches for retry
}

interface DownloadDestination {
    finalPath: string;
    tempPath: string;
}

interface DownloadTrackResult {
    success: boolean;
    /** Library path of the song. It differs when another file had the name. */
    filePath?: string;
    error?: string;
}

const INVALID_DOWNLOAD_DESTINATION = "Invalid download destination";
const DOWNLOAD_SEARCH_MS = 45_000;
type SearchAttempt = SearchTrackResult | { reconnect: SlskClient };
type TrackQuery = { artistName: string; trackTitle: string; timeoutMs: number };
const AUDIO_EXTENSIONS = [
    ".flac",
    ".mp3",
    ".m4a",
    ".ogg",
    ".opus",
    ".wav",
    ".aac",
] as const;

function recordFolderDecision(decision: AlbumFolderDecision): void {
    recordSoulseekAlbumFolderDecision(
        decision.outcome,
        decision.coherenceScore,
    );
    log.debug("Album folder selection decision", {
        outcome: decision.outcome,
        username: decision.username,
        folderName: decision.folderName,
        coherenceScore: decision.coherenceScore,
        compositeScore: decision.compositeScore,
        candidateCount: decision.candidateCount,
    });
}

function logSearchCount(
    searches: readonly AlbumBatchSearch[],
    concurrency: number,
): void {
    const count = searches.reduce(
        (total, { result }) =>
            total + Number(result.found && result.allMatches.length > 0),
        0,
    );
    sessionLog(
        "SOULSEEK",
        `Found matches for ${count}/${searches.length} tracks, downloading with concurrency ${concurrency}...`,
    );
}

class SoulseekService {
    private client: SlskClient | null = null;
    private session = new AbortController();
    private pendingClient: SlskClient | null = null;
    private activeSearches = 0;
    private connectPromise: Promise<void> | null = null;
    private lastConnectAttempt = 0;
    private lastFailedAttempt = 0;
    private readonly RECONNECT_COOLDOWN = 30000; // 30 seconds between reconnect attempts
    private readonly FAILED_RECONNECT_COOLDOWN = 5000; // 5 seconds after failed attempt
    private readonly DOWNLOAD_TIMEOUT_INITIAL = 60000; // 1 minute for first attempt
    private readonly DOWNLOAD_TIMEOUT_RETRY = 30000; // 30 seconds for retries
    private readonly MAX_DOWNLOAD_RETRIES = 5; // Try up to 5 different users (more retries with shorter timeouts)

    // Circuit breaker for failing users
    private failedUsers = new Map<
        string,
        { failures: number; lastFailure: Date }
    >();
    private readonly FAILURE_THRESHOLD = 3; // Block after 3 failures
    private readonly FAILURE_WINDOW = 300000; // 5 minute window

    // Concurrency tracking
    private activeDownloads = 0;
    private maxConcurrentDownloads = 0;

    // Connection health tracking
    private connectedAt: Date | null = null;
    private lastSuccessfulSearch: Date | null = null;
    private consecutiveEmptySearches = 0;
    private totalSearches = 0;
    private totalSuccessfulSearches = 0;
    private readonly MAX_CONSECUTIVE_EMPTY = 3; // After 3 empty searches, force reconnect

    constructor() {
        // Start periodic cleanup of failedUsers (every 5 minutes)
        const cleanupTimer = setInterval(
            () => this.cleanupFailedUsers(),
            5 * 60 * 1000,
        );
        cleanupTimer.unref?.();
    }

    /**
     * Normalize track title for better search results
     * Extracts main song name by removing live performance details, remasters, etc.
     * e.g. "Santa Claus Is Comin' to Town (Live at C.W. Post College, NY - Dec 1975)" → "Santa Claus Is Comin' to Town"
     */
    private normalizeTrackTitle(title: string): string {
        return normalizeSoulseekTrackTitle(title);
    }

    /** Join any login already in progress for the current session. */
    async connect(): Promise<void> {
        if (this.client) return;
        if (this.connectPromise) return this.connectPromise;
        const signal = AbortSignal.any([
            this.session.signal,
            AbortSignal.timeout(SOULSEEK_LOGIN_TIMEOUT_MS),
        ]);
        const pending = this.openSession(signal);
        this.connectPromise = pending;
        try {
            await pending;
            if (this.connectPromise !== pending) return;
            this.lastConnectAttempt = Date.now();
            this.lastFailedAttempt = 0;
        } catch (error) {
            if (this.connectPromise === pending)
                this.lastFailedAttempt = Date.now();
            throw error;
        } finally {
            if (this.connectPromise === pending) this.connectPromise = null;
        }
    }

    private async openSession(signal: AbortSignal): Promise<void> {
        const settings = await waitForSoulseek(signal, () =>
            getSystemSettings(),
        );
        if (!settings?.soulseekUsername || !settings?.soulseekPassword) {
            throw new Error("Soulseek credentials not configured");
        }

        signal.throwIfAborted();
        log.info("Connecting to Soulseek");
        sessionLog("SOULSEEK", "Connecting...");

        const client = createSoulseekClient();
        this.attachClientListeners(client);
        this.pendingClient = client;
        try {
            await loginSoulseekClient(
                client,
                settings.soulseekUsername,
                settings.soulseekPassword,
                { signal },
            );
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            log.error("Soulseek connection failed", { phase: "login" });
            sessionLog(
                "SOULSEEK",
                "Connection failed (detail in server log)",
                "ERROR",
            );
            throw new Error("Soulseek connection failed", { cause: error });
        } finally {
            if (this.pendingClient === client) this.pendingClient = null;
        }

        if (signal.aborted) {
            this.teardownClient(client);
            throw signal.reason;
        }
        this.client = client;
        this.connectedAt = new Date();
        this.consecutiveEmptySearches = 0;
        log.info("Connected to Soulseek network");
        sessionLog("SOULSEEK", "Connected to Soulseek network");
    }

    private attachClientListeners(client: SlskClient): void {
        client.on("server-error", () => {
            log.error("Soulseek client connection error", {
                phase: "connection",
            });
            sessionLog(
                "SOULSEEK",
                "Client connection error (detail in server log)",
                "ERROR",
            );
        });
        client.on("listen-error", (error) => {
            log.warn(
                "Soulseek incoming peer port could not be used; peers that must connect to us may fail",
                error,
            );
        });
        client.on("peer-error", (error, user) => {
            log.debug("Soulseek peer connection error", { user, error });
        });
        client.on("server-disconnect", () => {
            this.handleClientSessionLoss(
                client,
                "Soulseek server disconnected",
            );
        });
        client.on("relogged", () => {
            this.handleClientSessionLoss(
                client,
                "Another client logged in with the same Soulseek account",
            );
        });
    }

    private handleClientSessionLoss(client: SlskClient, message: string): void {
        if (this.client !== client && this.pendingClient !== client) return;
        log.warn(message);
        sessionLog("SOULSEEK", message, "WARN");
        this.endSession();
        this.forceDisconnect();
    }

    private endSession(): void {
        this.session.abort(new Error("Soulseek disconnected"));
        this.session = new AbortController();
        this.pendingClient = null;
        this.connectPromise = null;
        this.activeSearches = 0;
        this.activeDownloads = 0;
        this.lastFailedAttempt = 0;
    }

    /**
     * Force disconnect and clear client state
     */
    private forceDisconnect(): void {
        const uptime = this.connectedAt
            ? Math.round((Date.now() - this.connectedAt.getTime()) / 1000)
            : 0;
        sessionLog(
            "SOULSEEK",
            `Force disconnecting (was connected for ${uptime}s)`,
            "WARN",
        );
        this.teardownClient();
        this.client = null;
        this.connectedAt = null;
        this.lastConnectAttempt = 0; // Allow immediate reconnect
    }

    private teardownClient(client: SlskClient | null = this.client): void {
        if (!client) return;
        try {
            client.removeAllListeners();
        } catch {
            log.warn("Failed to remove Soulseek client listeners");
        }
        try {
            client.destroy();
        } catch {
            log.warn("Client teardown failed; continuing state reset");
            sessionLog(
                "SOULSEEK",
                "Client teardown failed; continuing state reset",
                "WARN",
            );
        }
    }

    /**
     * Ensure we have an active connection
     * @param force - If true, disconnect and reconnect even if client exists
     */
    private async ensureConnected(force: boolean = false): Promise<void> {
        if (force && this.client) {
            this.forceDisconnect();
        }

        if (this.client) {
            return;
        }

        // Prevent multiple simultaneous connection attempts
        if (this.connectPromise) {
            return this.connectPromise;
        }

        // Short cooldown after FAILED attempts (5s), longer after SUCCESS (30s)
        const now = Date.now();

        // If last successful connection was recent, respect cooldown
        if (
            !force &&
            this.lastConnectAttempt > 0 &&
            now - this.lastConnectAttempt < this.RECONNECT_COOLDOWN
        ) {
            throw new Error(
                "Connection cooldown - please wait before retrying",
            );
        }

        // If last FAILED attempt was very recent (5s), wait briefly
        if (
            !force &&
            this.lastFailedAttempt > 0 &&
            now - this.lastFailedAttempt < this.FAILED_RECONNECT_COOLDOWN
        ) {
            throw new Error(
                "Connection recently failed - please wait before retrying",
            );
        }

        return this.connect();
    }

    /**
     * Check if connected to Soulseek
     */
    isConnected(): boolean {
        return this.client !== null;
    }

    /**
     * Check if Soulseek is available (credentials configured)
     */
    async isAvailable(): Promise<boolean> {
        try {
            const settings = await getSystemSettings();
            return !!(settings?.soulseekUsername && settings?.soulseekPassword);
        } catch {
            return false;
        }
    }

    /**
     * Get connection status
     */
    async getStatus(): Promise<{
        connected: boolean;
        username: string | null;
    }> {
        const settings = await getSystemSettings();
        return {
            connected: this.client !== null,
            username: settings?.soulseekUsername || null,
        };
    }

    /** Collect candidates for at most two attempts using the same per-attempt window. */
    async searchTrack(
        artistName: string,
        trackTitle: string,
        isRetry = false,
        timeoutMs = DOWNLOAD_SEARCH_MS,
        { signal: caller }: { signal?: AbortSignal } = {},
    ): Promise<SearchTrackResult> {
        if (
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > DOWNLOAD_SEARCH_MS
        ) {
            throw new RangeError("Invalid Soulseek search timeout");
        }
        const query = { artistName, trackTitle, timeoutMs };
        const session = this.session.signal;
        const signal = caller ? AbortSignal.any([session, caller]) : session;
        signal.throwIfAborted();
        this.activeSearches++;
        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = await this.searchOnce(query, signal);
                if (signal.aborted) break;
                if (!("reconnect" in result)) return result;
                if (
                    isRetry ||
                    attempt > 0 ||
                    !this.canReconnect(result.reconnect)
                )
                    break;
                this.forceDisconnect();
            }
            return this.emptySearchResult();
        } finally {
            if (!session.aborted) this.activeSearches--;
        }
    }

    private canReconnect(client: SlskClient): boolean {
        return (
            this.client === client &&
            this.activeSearches === 1 &&
            this.activeDownloads === 0
        );
    }

    private async searchOnce(
        query: TrackQuery,
        signal: AbortSignal,
    ): Promise<SearchAttempt> {
        const searchId = ++this.totalSearches;
        const client = await this.getSearchClient(searchId);
        if (!client || signal.aborted || this.client !== client)
            return this.emptySearchResult();
        const { artistName, trackTitle, timeoutMs } = query;
        const req = this.buildSearchQuery(
            artistName,
            trackTitle,
            searchId,
            timeoutMs,
        );
        const start = Date.now();
        let rawResults: unknown;
        try {
            rawResults = await client.search({ req, timeout: timeoutMs });
        } catch (error) {
            if (signal.aborted || this.client !== client)
                return this.emptySearchResult();
            this.logRawSearchResults(searchId, null);
            return this.handleSearchFailure(
                error,
                client,
                searchId,
                Date.now() - start,
            );
        }
        if (signal.aborted || this.client !== client)
            return this.emptySearchResult();
        this.logRawSearchResults(searchId, rawResults);
        return this.handleSearchResults(
            rawResults,
            query,
            client,
            searchId,
            Date.now() - start,
        );
    }

    private handleSearchResults(
        rawResults: unknown,
        query: TrackQuery,
        client: SlskClient,
        searchId: number,
        searchDuration: number,
    ): SearchAttempt {
        try {
            const results = normalizeSearchResults(rawResults);
            if (results.length === 0) {
                return this.handleEmptySearch(client, searchId, searchDuration);
            }
            return this.selectSearchResults(
                results,
                query.artistName,
                query.trackTitle,
                searchId,
                searchDuration,
            );
        } catch (error) {
            log.error("Soulseek search result handling failed", {
                searchId,
                searchDuration,
                error,
            });
            return this.emptySearchResult();
        }
    }

    private async getSearchClient(
        searchId: number,
    ): Promise<SlskClient | null> {
        try {
            await this.ensureConnected();
        } catch (error) {
            log.error("Soulseek search connection failed", { searchId, error });
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Connection failed (detail in server log)`,
                "ERROR",
            );
            return null;
        }

        const client = this.client;
        if (!client) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Client not connected`,
                "ERROR",
            );
            return null;
        }
        return client;
    }

    private buildSearchQuery(
        artistName: string,
        trackTitle: string,
        searchId: number,
        timeoutMs: number,
    ): string {
        const normalizedTitle = this.normalizeTrackTitle(trackTitle);
        const query = `${artistName} ${normalizedTitle}`.trim();
        this.logSearchRequest(
            searchId,
            query,
            trackTitle,
            normalizedTitle,
            timeoutMs,
        );
        return query;
    }

    private emptySearchResult(): SearchTrackResult {
        return { found: false, bestMatch: null, allMatches: [] };
    }

    private logSearchRequest(
        searchId: number,
        query: string,
        trackTitle: string,
        normalizedTitle: string,
        timeoutMs: number,
    ): void {
        if (normalizedTitle !== trackTitle) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] Normalized: "${trackTitle}" → "${normalizedTitle}"`,
            );
        }
        const connectionAge = this.connectedAt
            ? Math.round((Date.now() - this.connectedAt.getTime()) / 1000)
            : 0;
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] Searching: "${query}" (timeout ${timeoutMs}ms, connected ${connectionAge}s, ${this.consecutiveEmptySearches} consecutive empty)`,
        );
    }

    private logRawSearchResults(searchId: number, rawResults: unknown): void {
        const count = rawResults
            ? Array.isArray(rawResults)
                ? rawResults.length
                : "not an array"
            : "null";
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] Raw results received: ${count}`,
        );
    }

    private handleSearchFailure(
        error: unknown,
        client: SlskClient,
        searchId: number,
        searchDuration: number,
    ): SearchAttempt {
        log.error("Soulseek search failed", {
            searchId,
            searchDuration,
            error,
        });
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] Search failed after ${searchDuration}ms (detail in server log)`,
            "ERROR",
        );
        this.consecutiveEmptySearches++;
        return this.consecutiveEmptySearches >= 2
            ? { reconnect: client }
            : this.emptySearchResult();
    }

    private handleEmptySearch(
        client: SlskClient,
        searchId: number,
        searchDuration: number,
    ): SearchAttempt {
        this.consecutiveEmptySearches++;
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] No results found after ${searchDuration}ms (${this.consecutiveEmptySearches}/${this.MAX_CONSECUTIVE_EMPTY} consecutive empty)`,
            "WARN",
        );
        return this.consecutiveEmptySearches >= this.MAX_CONSECUTIVE_EMPTY
            ? { reconnect: client }
            : this.emptySearchResult();
    }

    private selectSearchResults(
        results: SearchResult[],
        artistName: string,
        trackTitle: string,
        searchId: number,
        searchDuration: number,
    ): SearchTrackResult {
        this.consecutiveEmptySearches = 0;
        this.lastSuccessfulSearch = new Date();
        this.totalSuccessfulSearches++;
        const successRate = Math.round(
            (this.totalSuccessfulSearches / this.totalSearches) * 100,
        );
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] Found ${results.length} results in ${searchDuration}ms (success rate: ${successRate}%)`,
        );
        const audioFiles = results.filter((result) =>
            AUDIO_EXTENSIONS.some((extension) =>
                result.file.toLowerCase().endsWith(extension),
            ),
        );
        if (audioFiles.length === 0) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] No audio files in ${results.length} results`,
                "WARN",
            );
            return this.emptySearchResult();
        }
        return this.rankSearchResults(
            audioFiles,
            artistName,
            trackTitle,
            searchId,
        );
    }

    private rankSearchResults(
        audioFiles: SearchResult[],
        artistName: string,
        trackTitle: string,
        searchId: number,
    ): SearchTrackResult {
        const rankedMatches = this.rankAllResults(
            audioFiles,
            artistName,
            trackTitle,
        );
        if (rankedMatches.length === 0) {
            sessionLog(
                "SOULSEEK",
                `[Search #${searchId}] No suitable match found from ${audioFiles.length} audio files`,
                "WARN",
            );
            return this.emptySearchResult();
        }

        const best = rankedMatches[0];
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] ✓ MATCH: ${best.filename} | ${best.quality} | ${Math.round(best.size / 1024 / 1024)}MB | User: ${best.username} | Score: ${best.score}`,
        );
        sessionLog(
            "SOULSEEK",
            `[Search #${searchId}] Found ${rankedMatches.length} alternative sources for retry`,
        );
        return { found: true, bestMatch: best, allMatches: rankedMatches };
    }

    /**
     * Check if a user should be blocked due to recent failures
     */
    private isUserBlocked(username: string): boolean {
        const record = this.failedUsers.get(username);
        if (!record) return false;

        // Clear old failures outside the window
        if (Date.now() - record.lastFailure.getTime() > this.FAILURE_WINDOW) {
            this.failedUsers.delete(username);
            return false;
        }

        return record.failures >= this.FAILURE_THRESHOLD;
    }

    /**
     * Periodically clean up expired entries from failedUsers Map
     * Called every 5 minutes to prevent unbounded memory growth
     */
    private cleanupFailedUsers(): void {
        const now = Date.now();
        let cleaned = 0;
        for (const [username, record] of this.failedUsers.entries()) {
            if (now - record.lastFailure.getTime() > this.FAILURE_WINDOW) {
                this.failedUsers.delete(username);
                cleaned++;
            }
        }
        if (cleaned > 0) {
            sessionLog(
                "SOULSEEK",
                `Cleaned up ${cleaned} expired user failure records`,
            );
        }
    }

    /**
     * Record a user failure for circuit breaker
     */
    private recordUserFailure(username: string): void {
        const record = this.failedUsers.get(username) || {
            failures: 0,
            lastFailure: new Date(),
        };
        record.failures++;
        record.lastFailure = new Date();
        this.failedUsers.set(username, record);

        if (record.failures >= this.FAILURE_THRESHOLD) {
            sessionLog(
                "SOULSEEK",
                `User ${username} blocked: ${
                    record.failures
                } failures in ${Math.round(
                    this.FAILURE_WINDOW / 60000,
                )}min window`,
                "WARN",
            );
        }
    }

    private sanitizeDownloadComponent(name: string): string | null {
        const sanitized = name.replace(/[<>:"/\\|?*]/g, "_").trim();
        if (!sanitized || sanitized === "." || sanitized === "..") {
            return null;
        }
        return sanitized;
    }

    private resolveDownloadDestination(
        musicPath: string,
        artistName: string,
        albumName: string,
        filename: string,
    ): DownloadDestination | null {
        const artist = this.sanitizeDownloadComponent(artistName);
        const album = this.sanitizeDownloadComponent(albumName);
        const file = this.sanitizeDownloadComponent(filename);
        if (!artist || !album || !file) {
            return null;
        }

        const relativePath = path.join(artist, album, file);
        const singlesRoot = path.resolve(musicPath, "Singles");
        const finalPath = safeResolvePath(singlesRoot, relativePath);
        const tempPath = safeResolvePath(singlesRoot, `${relativePath}.part`);
        if (!finalPath || !tempPath) {
            return null;
        }
        return { finalPath, tempPath };
    }

    /**
     * Rank all search results and return sorted matches (best first)
     * Filters out matches below minimum score threshold and blocked users
     */
    private rankAllResults(
        results: SearchResult[],
        artistName: string,
        trackTitle: string,
    ): TrackMatch[] {
        // Normalize search terms for matching
        const normalizedArtist = normalizeSoulseekSearchTerm(
            artistName,
            "artist",
        );
        const normalizedTitle = normalizeSoulseekSearchTerm(
            trackTitle,
            "title",
        );

        // Get first word of artist for fuzzy matching
        const artistWords = normalizedArtist.split(/\s+/);
        const artistFirstWord = artistWords[0];
        // If first word is short (e.g. "of", "a"), try second word too
        const artistSecondWord =
            artistWords.length > 1 && artistFirstWord.length < 3
                ? artistWords[1]
                : "";
        // Get first few significant words of title
        const titleWords = normalizedTitle
            .split(/\s+/)
            .filter((w) => w.length > 2)
            .slice(0, 3);

        // Filter out blocked users first
        const availableResults = results.filter(
            (file) => !this.isUserBlocked(file.user),
        );

        const scored = availableResults.map((file) => {
            const filename = (file.file || "").toLowerCase();
            const normalizedFilename = filename.replace(/[^a-z0-9]/g, "");
            const shortFilename = filename.split(/[/\\]/).pop() || filename;

            let score = 0;

            // Strongly prefer files with slots available (+40)
            if (file.slots) score += 40;

            // Prefer high-speed peers
            if (file.speed > 1000000)
                score += 15; // >1MB/s
            else if (file.speed > 500000) score += 5; // >500KB/s

            // Check if filename contains artist (full or first word)
            if (
                normalizedFilename.includes(normalizedArtist.replace(/\s/g, ""))
            ) {
                score += 50; // Full artist match
            } else if (
                (artistFirstWord.length >= 3 &&
                    normalizedFilename.includes(artistFirstWord)) ||
                (artistSecondWord &&
                    normalizedFilename.includes(artistSecondWord))
            ) {
                score += 35; // Partial artist match (first/second word)
            }

            // Check if filename contains title (full or partial)
            const titleNoSpaces = normalizedTitle.replace(/\s/g, "");
            if (
                titleNoSpaces.length > 0 &&
                normalizedFilename.includes(titleNoSpaces)
            ) {
                score += 50; // Full title match
            } else if (
                titleWords.length > 0 &&
                titleWords.every((w) => normalizedFilename.includes(w))
            ) {
                score += 40; // All significant title words match
            } else if (
                titleWords.length > 0 &&
                titleWords.some(
                    (w) => w.length > 4 && normalizedFilename.includes(w),
                )
            ) {
                score += 25; // At least one significant title word matches
            }

            // Prefer FLAC (+30)
            if (filename.endsWith(".flac")) score += 30;
            // Then high-quality MP3 (+20 for 320, +10 for 256)
            else if (filename.endsWith(".mp3") && (file.bitrate || 0) >= 320)
                score += 20;
            else if (filename.endsWith(".mp3") && (file.bitrate || 0) >= 256)
                score += 10;

            // Prefer reasonable file sizes
            const sizeMB = (file.size || 0) / 1024 / 1024;
            if (sizeMB >= 3 && sizeMB <= 100) score += 10;
            if (sizeMB >= 10 && sizeMB <= 50) score += 5; // FLAC range

            // Prefer higher speed peers
            if (file.speed > 1000000) score += 5; // >1MB/s

            const quality = this.getQualityFromFilename(
                file.file,
                file.bitrate,
            );

            return {
                username: file.user,
                filename: shortFilename,
                fullPath: file.file,
                size: file.size,
                bitRate: file.bitrate,
                quality,
                score,
                slots: file.slots,
                speed: file.speed,
            };
        });

        // Sort by score descending, filter by minimum threshold
        // Score 20+ is acceptable: slots(20) OR artist match(35-50) OR title match(25-50)
        return scored
            .filter((m) => m.score >= 20)
            .sort((a, b) => b.score - a.score)
            .slice(0, 10); // Keep top 10 for retry purposes
    }

    /**
     * Download a track to a temporary file and atomically finalize it.
     * @param match - Remote Soulseek match to download.
     * @param destPath - Final destination path.
     * @param attemptNumber - Zero-based retry number used for timeout selection.
     * @param tempPath - Prevalidated staging path for a single-track transfer.
     * @param options - Batch cancellation and shutdown signal, when applicable.
     */
    async downloadTrack(
        match: TrackMatch,
        destPath: string,
        attemptNumber: number = 0,
        tempPath: string = `${destPath}.part`,
        options: { signal?: AbortSignal } = {},
    ): Promise<DownloadTrackResult> {
        options.signal?.throwIfAborted();
        const { signal } = this.session;
        this.activeDownloads++;
        this.maxConcurrentDownloads = Math.max(
            this.maxConcurrentDownloads,
            this.activeDownloads,
        );
        sessionLog(
            "SOULSEEK",
            `Active downloads: ${this.activeDownloads}/${this.maxConcurrentDownloads} max`,
        );
        try {
            return await this.prepareDownload(
                match,
                destPath,
                attemptNumber,
                options.signal ? batchPartialPath(destPath) : tempPath,
                options.signal,
            );
        } finally {
            if (!signal.aborted) this.activeDownloads--;
        }
    }

    private async prepareDownload(
        match: TrackMatch,
        destPath: string,
        attemptNumber: number,
        tempPath: string,
        signal?: AbortSignal,
    ): Promise<DownloadTrackResult> {
        const timeout =
            attemptNumber === 0
                ? this.DOWNLOAD_TIMEOUT_INITIAL
                : this.DOWNLOAD_TIMEOUT_RETRY;
        try {
            await this.ensureConnected();
        } catch (error) {
            return { success: false, error: this.toError(error).message };
        }

        const client = this.client;
        if (!client) {
            return { success: false, error: "Not connected" };
        }

        signal?.throwIfAborted();
        const directoryError = await this.createDestinationDirectory(destPath);
        signal?.throwIfAborted();
        if (directoryError) return directoryError;
        sessionLog(
            "SOULSEEK",
            `Downloading from ${match.username}: ${match.filename}`,
        );
        return this.executeDownload(
            client,
            match,
            destPath,
            tempPath,
            timeout,
            signal,
        );
    }

    private async createDestinationDirectory(
        destPath: string,
    ): Promise<DownloadTrackResult | null> {
        const destDir = path.dirname(destPath);
        try {
            await mkdir(destDir, { recursive: true });
            return null;
        } catch (error) {
            const message = this.toError(error).message;
            log.error("Failed to create Soulseek destination directory", {
                destDir,
                error,
            });
            sessionLog(
                "SOULSEEK",
                "Failed to create directory (detail in server log)",
                "ERROR",
            );
            return {
                success: false,
                error: `Cannot create destination directory: ${message}`,
            };
        }
    }

    private async executeDownload(
        client: SlskClient,
        match: TrackMatch,
        destPath: string,
        tempPath: string,
        timeout: number,
        signal?: AbortSignal,
    ): Promise<DownloadTrackResult> {
        let cleanup = !!signal;
        try {
            const outcome = await runTrackTransfer(client, match, {
                tempPath,
                timeout,
                signal,
            });
            signal?.throwIfAborted();
            if (outcome.kind === "start-error") {
                return this.handleSynchronousDownloadError(
                    outcome.error,
                    match,
                );
            }
            if (outcome.kind === "failed") {
                return this.handleDownloadRejection(outcome.error, match);
            }
            if (outcome.kind === "timeout") {
                cleanup = true;
                return this.handleDownloadTimeout(match, timeout);
            }
            cleanup = true;
            const result = await this.finalizeDownload(
                match,
                destPath,
                tempPath,
                signal,
            );
            cleanup = !result.success;
            return result;
        } finally {
            if (cleanup) await removePartialFile(tempPath);
        }
    }

    private handleDownloadTimeout(
        match: TrackMatch,
        timeout: number,
    ): DownloadTrackResult {
        sessionLog(
            "SOULSEEK",
            `Download timed out after ${timeout / 1000}s: ${match.filename}`,
            "WARN",
        );
        this.recordUserFailure(match.username);
        return { success: false, error: "Download timed out" };
    }

    private handleDownloadRejection(
        reason: unknown,
        match: TrackMatch,
    ): DownloadTrackResult {
        const error = this.toError(reason);
        const errorInfo = categorizeDownloadError(error);
        log.error("Soulseek download failed", {
            username: match.username,
            filename: match.filename,
            errorType: errorInfo.type,
            error,
        });
        sessionLog(
            "SOULSEEK",
            "Download failed (detail in server log)",
            "ERROR",
        );
        if (errorInfo.skipUser) this.recordUserFailure(match.username);
        return { success: false, error: error.message };
    }

    private handleSynchronousDownloadError(
        reason: unknown,
        match: TrackMatch,
    ): DownloadTrackResult {
        const error = this.toError(reason);
        log.error("Soulseek download threw synchronously", {
            username: match.username,
            filename: match.filename,
            error,
        });
        sessionLog(
            "SOULSEEK",
            "Download failed synchronously (detail in server log)",
            "ERROR",
        );
        return { success: false, error: `Synchronous error: ${error.message}` };
    }

    private async finalizeDownload(
        match: TrackMatch,
        destPath: string,
        tempPath: string,
        signal?: AbortSignal,
    ): Promise<DownloadTrackResult> {
        try {
            const filePath = await publishDownload(tempPath, destPath, signal);
            sessionLog(
                "SOULSEEK",
                `✓ Downloaded: ${match.filename} (${Math.round(match.size / 1024)}KB)`,
            );
            return { success: true, filePath };
        } catch (error) {
            signal?.throwIfAborted();
            log.error("Failed to finalize Soulseek download", {
                destPath,
                tempPath,
                error,
            });
            sessionLog("SOULSEEK", "File not found after download", "ERROR");
            return { success: false, error: "File not written" };
        }
    }

    private toError(reason: unknown): Error {
        return reason instanceof Error ? reason : new Error(String(reason));
    }

    /**
     * Search and download a track in one operation
     * Includes retry logic - tries multiple users if first fails/times out
     */
    async searchAndDownload(
        artistName: string,
        trackTitle: string,
        albumName: string,
        musicPath: string,
    ): Promise<{ success: boolean; filePath?: string; error?: string }> {
        // Search for the track
        const searchResult = await this.searchTrack(artistName, trackTitle);

        if (!searchResult.found || searchResult.allMatches.length === 0) {
            return { success: false, error: "No suitable match found" };
        }

        const errors: string[] = [];

        // Try up to MAX_DOWNLOAD_RETRIES different users
        const matchesToTry = searchResult.allMatches.slice(
            0,
            this.MAX_DOWNLOAD_RETRIES,
        );

        for (let attempt = 0; attempt < matchesToTry.length; attempt++) {
            const match = matchesToTry[attempt];

            sessionLog(
                "SOULSEEK",
                `Attempt ${attempt + 1}/${matchesToTry.length}: Trying ${
                    match.username
                } for ${match.filename}`,
            );

            const destination = this.resolveDownloadDestination(
                musicPath,
                artistName,
                albumName,
                match.filename,
            );
            if (!destination) {
                return { success: false, error: INVALID_DOWNLOAD_DESTINATION };
            }

            // Download with timeout
            const downloadResult = await this.downloadTrack(
                match,
                destination.finalPath,
                0,
                destination.tempPath,
            );

            if (downloadResult.success) {
                if (attempt > 0) {
                    sessionLog(
                        "SOULSEEK",
                        `✓ Success on attempt ${attempt + 1} (user: ${
                            match.username
                        })`,
                    );
                }
                return { success: true, filePath: downloadResult.filePath };
            }

            // Log failure and try next user
            const errorMsg = downloadResult.error || "Unknown error";
            errors.push(`${match.username}: ${errorMsg}`);
            log.warn("Soulseek download attempt failed", {
                attempt: attempt + 1,
                username: match.username,
                filename: match.filename,
                error: errorMsg,
            });
            sessionLog(
                "SOULSEEK",
                `Attempt ${attempt + 1} failed, trying next user (detail in server log)`,
                "WARN",
            );
        }

        // All attempts failed
        sessionLog(
            "SOULSEEK",
            `All ${matchesToTry.length} download attempts failed for: ${artistName} - ${trackTitle}`,
            "ERROR",
        );
        return {
            success: false,
            error: `All ${matchesToTry.length} attempts failed: ${errors.join(
                "; ",
            )}`,
        };
    }

    /**
     * Download best match from pre-searched results
     * Used when search was already done separately (e.g., for retry functionality)
     */
    async downloadBestMatch(
        artistName: string,
        trackTitle: string,
        albumName: string,
        allMatches: TrackMatch[],
        musicPath: string,
    ): Promise<{ success: boolean; filePath?: string; error?: string }> {
        if (allMatches.length === 0) {
            return { success: false, error: "No matches provided" };
        }

        const errors: string[] = [];

        // Try up to MAX_DOWNLOAD_RETRIES different users
        const matchesToTry = allMatches.slice(0, this.MAX_DOWNLOAD_RETRIES);

        for (let attempt = 0; attempt < matchesToTry.length; attempt++) {
            const match = matchesToTry[attempt];

            sessionLog(
                "SOULSEEK",
                `[${artistName} - ${trackTitle}] Attempt ${attempt + 1}/${
                    matchesToTry.length
                }: Trying ${match.username}`,
            );

            const destination = this.resolveDownloadDestination(
                musicPath,
                artistName,
                albumName,
                match.filename,
            );
            if (!destination) {
                return { success: false, error: INVALID_DOWNLOAD_DESTINATION };
            }

            // Download with timeout
            const downloadResult = await this.downloadTrack(
                match,
                destination.finalPath,
                0,
                destination.tempPath,
            );

            if (downloadResult.success) {
                if (attempt > 0) {
                    sessionLog(
                        "SOULSEEK",
                        `✓ Success on attempt ${attempt + 1} (user: ${
                            match.username
                        })`,
                    );
                }
                return { success: true, filePath: downloadResult.filePath };
            }

            // Log failure and try next user
            const errorMsg = downloadResult.error || "Unknown error";
            errors.push(`${match.username}: ${errorMsg}`);
            log.warn("Soulseek download attempt failed", {
                attempt: attempt + 1,
                username: match.username,
                filename: match.filename,
                error: errorMsg,
            });
            sessionLog(
                "SOULSEEK",
                `Attempt ${attempt + 1} failed (detail in server log)`,
                "WARN",
            );
        }

        // All attempts failed
        return {
            success: false,
            error: `All ${matchesToTry.length} attempts failed: ${errors.join(
                "; ",
            )}`,
        };
    }

    /** Search an album and retain one download outcome per request in input order. */
    async searchAndDownloadBatch(
        tracks: AlbumBatchTrack[],
        musicPath: string,
        concurrency: number = 4,
        _expectedTrackCount: number = tracks.length,
        { signal: caller }: { signal?: AbortSignal } = {},
    ): Promise<AlbumBatchDownloadResult> {
        validateTrackBatch(tracks, concurrency);
        const signal = AbortSignal.any([
            this.session.signal,
            getRuntimeDrainSignal(),
            ...(caller ? [caller] : []),
        ]);
        signal.throwIfAborted();
        sessionLog(
            "SOULSEEK",
            `Queueing searches for ${tracks.length} tracks...`,
        );
        const searchResults = await searchAlbumBatch(tracks, {
            signal,
            search: (track, signal) =>
                this.searchTrack(
                    track.artist,
                    track.title,
                    false,
                    DOWNLOAD_SEARCH_MS,
                    { signal },
                ),
        });
        logSearchCount(searchResults, concurrency);

        const results = await downloadAlbumBatch(searchResults, concurrency, {
            signal,
            downloadWithRetry: (track, matches) =>
                this.downloadWithRetry(track, matches, musicPath, signal),
            recordDecision: recordFolderDecision,
        });

        sessionLog(
            "SOULSEEK",
            `Batch complete: ${results.successful} succeeded, ${results.failed} failed`,
        );

        return results;
    }

    private async downloadWithRetry(
        track: AlbumBatchTrack,
        allMatches: TrackMatch[],
        musicPath: string,
        signal: AbortSignal,
    ): Promise<{ success: boolean; filePath?: string; error?: string }> {
        const errors: string[] = [];
        const label = `[${track.artist} - ${track.title}]`;
        const matchesToTry = allMatches.slice(0, this.MAX_DOWNLOAD_RETRIES);

        for (let attempt = 0; attempt < matchesToTry.length; attempt++) {
            signal.throwIfAborted();
            const match = matchesToTry[attempt];

            sessionLog(
                "SOULSEEK",
                `${label} Attempt ${attempt + 1}/${
                    matchesToTry.length
                }: Trying ${match.username}`,
            );

            const destination = this.resolveDownloadDestination(
                musicPath,
                track.artist,
                track.album,
                match.filename,
            );
            if (!destination) {
                return { success: false, error: INVALID_DOWNLOAD_DESTINATION };
            }

            const result = await this.downloadTrack(
                match,
                destination.finalPath,
                attempt,
                destination.tempPath,
                { signal },
            );
            if (result.success) {
                if (attempt > 0) {
                    sessionLog(
                        "SOULSEEK",
                        `${label} ✓ Success on attempt ${attempt + 1}`,
                    );
                }
                return { success: true, filePath: result.filePath };
            }
            errors.push(`${match.username}: ${result.error}`);
        }

        sessionLog(
            "SOULSEEK",
            `${label} All ${matchesToTry.length} attempts failed`,
            "ERROR",
        );
        return { success: false, error: errors.join("; ") };
    }

    /**
     * Get quality string from filename/bitrate
     */
    private getQualityFromFilename(filename: string, bitRate?: number): string {
        const lowerFilename = filename.toLowerCase();
        if (lowerFilename.endsWith(".flac")) return "FLAC";
        if (lowerFilename.endsWith(".wav")) return "WAV";
        if (lowerFilename.endsWith(".mp3")) {
            if (bitRate && bitRate >= 320) return "MP3 320";
            if (bitRate && bitRate >= 256) return "MP3 256";
            if (bitRate && bitRate >= 192) return "MP3 192";
            return "MP3";
        }
        if (lowerFilename.endsWith(".m4a") || lowerFilename.endsWith(".aac"))
            return "AAC";
        if (lowerFilename.endsWith(".ogg")) return "OGG";
        if (lowerFilename.endsWith(".opus")) return "OPUS";
        return "Unknown";
    }

    /**
     * Disconnect from Soulseek
     */
    disconnect(): void {
        this.endSession();
        this.teardownClient();
        this.client = null;
        this.connectedAt = null;
        this.lastConnectAttempt = 0;
        sessionLog("SOULSEEK", "Disconnected");
    }
}

/** Shared connection and transfer state for direct Soulseek operations. */
export const soulseekService = new SoulseekService();
