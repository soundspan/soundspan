import axios from "axios";
import { prisma } from "../utils/db";
import {
    TRACK_BROWSE_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";
import { logger } from "../utils/logger";
import { redisClient } from "../utils/redis";
import { normalizeForFuzzyMatch } from "../utils/artistNormalization";
import { BRAND_USER_AGENT } from "../config/brand";
import { resolveMusicPath } from "./localTrackFile";

const LRCLIB_BASE_URL = "https://lrclib.net/api";
const LRCLIB_USER_AGENT = BRAND_USER_AGENT;
const EMBEDDED_LOOKUP_TIMEOUT_MS = 5000;
const LRCLIB_LOOKUP_TIMEOUT_MS = 12000;
// Lyrics are effectively immutable for our usage; cache aggressively.
const EXTERNAL_LYRICS_CACHE_TTL_SECONDS = 365 * 24 * 60 * 60;
// A miss expires, because LRCLIB grows. Stored and external misses use the same limit.
const LYRICS_MISS_TTL_SECONDS = 30 * 24 * 60 * 60;
const LRCLIB_MAX_CONCURRENCY = 2;
const LRCLIB_MIN_REQUEST_INTERVAL_MS = 250;
const LRCLIB_BACKOFF_KEY = "lyrics:lrclib:backoff_until";
const LRCLIB_DEFAULT_429_BACKOFF_SECONDS = 120;
const LRCLIB_DEFAULT_FAILURE_BACKOFF_SECONDS = 30;
const LRCLIB_MAX_BACKOFF_SECONDS = 15 * 60;

// Used when Redis rejects the shared backoff, so that this process still pauses.
let lrclibLocalBackoffUntil = 0;
let lrclibActiveRequests = 0;
let lrclibNextDispatchAt = 0;
let lrclibDispatchTimer: NodeJS.Timeout | null = null;
const lrclibWaitQueue: Array<() => void> = [];

interface LrclibResponse {
    id: number;
    trackName: string;
    artistName: string;
    albumName: string;
    duration: number;
    instrumental: boolean;
    plainLyrics: string | null;
    syncedLyrics: string | null;
}

export interface LyricsResult {
    syncedLyrics: string | null;
    plainLyrics: string | null;
    source: string; // "lrclib", "embedded", "none"
    synced: boolean;
}

interface LyricsPayload {
    syncedLyrics: string | null;
    plainLyrics: string | null;
}

/** "unavailable" means that LRCLIB gave no answer. It says nothing about the song. */
type LrclibOutcome =
    | { status: "found"; lyrics: LyricsPayload }
    | { status: "not-found" }
    | { status: "unavailable" };

const LRCLIB_NOT_FOUND: LrclibOutcome = { status: "not-found" };
const LRCLIB_UNAVAILABLE: LrclibOutcome = { status: "unavailable" };

export interface LyricsLookupContext {
    artistName?: string;
    trackName?: string;
    albumName?: string;
    duration?: number;
}

function toLyricsResult(payload: LyricsPayload, source: string): LyricsResult {
    return {
        syncedLyrics: payload.syncedLyrics,
        plainLyrics: payload.plainLyrics,
        source,
        synced: !!payload.syncedLyrics,
    };
}

function noLyricsResult(): LyricsResult {
    return toLyricsResult({ syncedLyrics: null, plainLyrics: null }, "none");
}

function withTimeout<T>(
    fn: () => Promise<T>,
    timeoutMs: number,
    onTimeout: () => T,
): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let settled = false;

        const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            resolve(onTimeout());
        }, timeoutMs);

        fn()
            .then((value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(value);
            })
            .catch((error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                reject(error);
            });
    });
}

async function cacheLyrics(
    trackId: string,
    source: "lrclib" | "embedded" | "none",
    payload: LyricsPayload,
): Promise<void> {
    await prisma.trackLyrics.upsert({
        where: { trackId },
        update: {
            syncedLyrics: payload.syncedLyrics,
            plainLyrics: payload.plainLyrics,
            source,
        },
        create: {
            trackId,
            syncedLyrics: payload.syncedLyrics,
            plainLyrics: payload.plainLyrics,
            source,
        },
    });
}

function normalizeLyricsCachePart(value: string): string {
    // Only case and spacing are folded, so that each title keeps its own entry.
    return value
        .normalize("NFC")
        .toLowerCase()
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[%:]/g, encodeURIComponent);
}

function buildExternalLyricsCacheKey(context: LyricsLookupContext): string {
    const artist = normalizeLyricsCachePart(context.artistName || "");
    const track = normalizeLyricsCachePart(context.trackName || "");
    const album = normalizeLyricsCachePart(context.albumName || "");
    const roundedDuration =
        typeof context.duration === "number" && context.duration > 0
            ? Math.round(context.duration)
            : 0;

    // Entries without a version mix up songs whose names have no Latin letters.
    return `lyrics:external:v2:${artist}:${track}:${album}:${roundedDuration}`;
}

function buildLrclibDurationCandidates(duration?: number): number[] {
    if (
        typeof duration !== "number" ||
        !Number.isFinite(duration) ||
        duration <= 0
    ) {
        return [];
    }

    const rounded = Math.max(1, Math.round(duration));
    return Array.from(
        new Set(
            [
                rounded,
                rounded - 1,
                rounded + 1,
                rounded - 2,
                rounded + 2,
            ].filter((value) => value > 0),
        ),
    );
}

function scoreLrclibCandidate(
    candidate: LrclibResponse,
    artistName: string,
    trackName: string,
    albumName?: string,
): number {
    const candidateArtist = normalizeForFuzzyMatch(candidate.artistName || "");
    const candidateTrack = normalizeForFuzzyMatch(candidate.trackName || "");
    const candidateAlbum = normalizeForFuzzyMatch(candidate.albumName || "");
    const targetArtist = normalizeForFuzzyMatch(artistName);
    const targetTrack = normalizeForFuzzyMatch(trackName);
    const targetAlbum = normalizeForFuzzyMatch(albumName || "");

    let score = 0;

    if (candidateTrack === targetTrack) score += 6;
    else if (
        candidateTrack.includes(targetTrack) ||
        targetTrack.includes(candidateTrack)
    )
        score += 2;

    if (candidateArtist === targetArtist) score += 5;
    else if (
        candidateArtist.includes(targetArtist) ||
        targetArtist.includes(candidateArtist)
    )
        score += 2;

    if (targetAlbum) {
        if (candidateAlbum === targetAlbum) score += 3;
        else if (
            candidateAlbum &&
            (candidateAlbum.includes(targetAlbum) ||
                targetAlbum.includes(candidateAlbum))
        )
            score += 1;
    }

    if (candidate.syncedLyrics) score += 1;
    return score;
}

async function cacheExternalLyricsResult(
    cacheKey: string,
    result: LyricsResult,
): Promise<void> {
    try {
        const ttlSeconds =
            result.source === "none"
                ? LYRICS_MISS_TTL_SECONDS
                : EXTERNAL_LYRICS_CACHE_TTL_SECONDS;
        await redisClient.setEx(cacheKey, ttlSeconds, JSON.stringify(result));
    } catch (error) {
        logger.warn(
            `[Lyrics] Failed to cache external lyrics result: ${error}`,
        );
    }
}

async function getExternalLyricsFromCache(
    cacheKey: string,
): Promise<LyricsResult | null> {
    try {
        const cached = await redisClient.get(cacheKey);
        if (!cached) return null;

        const parsed = JSON.parse(cached) as LyricsResult;
        if (
            typeof parsed?.source === "string" &&
            typeof parsed?.synced === "boolean"
        ) {
            return {
                syncedLyrics: parsed.syncedLyrics ?? null,
                plainLyrics: parsed.plainLyrics ?? null,
                source: parsed.source,
                synced: parsed.synced,
            };
        }
    } catch (error) {
        logger.warn(`[Lyrics] Failed to read external lyrics cache: ${error}`);
    }
    return null;
}

function parseRetryAfterSeconds(value: unknown): number | null {
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== "string" && typeof raw !== "number") {
        return null;
    }

    const asString = String(raw).trim();
    if (!asString) return null;

    const deltaSeconds = Number(asString);
    if (Number.isFinite(deltaSeconds) && deltaSeconds >= 0) {
        return Math.floor(deltaSeconds);
    }

    const retryDateMs = Date.parse(asString);
    if (Number.isNaN(retryDateMs)) {
        return null;
    }

    const remainingSeconds = Math.ceil((retryDateMs - Date.now()) / 1000);
    return remainingSeconds > 0 ? remainingSeconds : 0;
}

async function getLrclibBackoffUntilMs(): Promise<number> {
    try {
        const value = await redisClient.get(LRCLIB_BACKOFF_KEY);
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return lrclibLocalBackoffUntil;
        return Math.max(parsed, lrclibLocalBackoffUntil);
    } catch (error) {
        logger.warn(`[Lyrics] Failed to read LRCLIB backoff state: ${error}`);
        return lrclibLocalBackoffUntil;
    }
}

async function setLrclibBackoff(
    seconds: number,
    reason: string,
): Promise<void> {
    const clamped = Math.max(
        1,
        Math.min(LRCLIB_MAX_BACKOFF_SECONDS, Math.floor(seconds)),
    );
    const backoffUntil = Date.now() + clamped * 1000;

    try {
        const existingUntil = await getLrclibBackoffUntilMs();
        // Do not shorten an existing backoff period.
        if (existingUntil >= backoffUntil) return;

        await redisClient.setEx(
            LRCLIB_BACKOFF_KEY,
            clamped,
            String(backoffUntil),
        );
        logger.warn(
            `[Lyrics] LRCLIB backoff enabled for ${clamped}s (${reason})`,
        );
    } catch (error) {
        lrclibLocalBackoffUntil = backoffUntil;
        logger.warn(`[Lyrics] Failed to set LRCLIB backoff state: ${error}`);
    }
}

async function shouldSkipLrclibRequest(requestLabel: string): Promise<boolean> {
    const backoffUntil = await getLrclibBackoffUntilMs();
    if (backoffUntil <= Date.now()) return false;

    logger.debug(
        `[Lyrics] Skipping LRCLIB request during backoff for ${requestLabel}`,
    );
    return true;
}

/**
 * LRCLIB answers 404 for an unknown song and 400 for a request that it cannot
 * serve, such as a duration above one hour. A very long title can get 414.
 * All of them are about the song only.
 */
function isLrclibMissStatus(status: unknown): boolean {
    return status === 404 || status === 400 || status === 414;
}

async function applyLrclibBackoffForError(
    error: any,
    requestLabel: string,
): Promise<void> {
    const status = error?.response?.status;
    if (status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(
            error?.response?.headers?.["retry-after"],
        );
        await setLrclibBackoff(
            retryAfterSeconds ?? LRCLIB_DEFAULT_429_BACKOFF_SECONDS,
            `429 on ${requestLabel}`,
        );
        return;
    }

    if (!isLrclibMissStatus(status)) {
        await setLrclibBackoff(
            LRCLIB_DEFAULT_FAILURE_BACKOFF_SECONDS,
            `${status ?? error?.code ?? "no response"} on ${requestLabel}`,
        );
    }
}

function scheduleLrclibDispatch(): void {
    if (lrclibDispatchTimer) return;

    const dispatch = () => {
        lrclibDispatchTimer = null;

        while (
            lrclibActiveRequests < LRCLIB_MAX_CONCURRENCY &&
            lrclibWaitQueue.length > 0
        ) {
            const now = Date.now();
            if (now < lrclibNextDispatchAt) {
                lrclibDispatchTimer = setTimeout(
                    dispatch,
                    lrclibNextDispatchAt - now,
                );
                return;
            }

            const resolveNext = lrclibWaitQueue.shift();
            if (!resolveNext) return;

            lrclibActiveRequests += 1;
            lrclibNextDispatchAt = Date.now() + LRCLIB_MIN_REQUEST_INTERVAL_MS;
            resolveNext();
        }
    };

    dispatch();
}

async function acquireLrclibPermit(): Promise<() => void> {
    await new Promise<void>((resolve) => {
        lrclibWaitQueue.push(resolve);
        scheduleLrclibDispatch();
    });

    let released = false;
    return () => {
        if (released) return;
        released = true;
        lrclibActiveRequests = Math.max(0, lrclibActiveRequests - 1);
        scheduleLrclibDispatch();
    };
}

/** Returns null when LRCLIB is paused. A failed request starts a pause. */
async function runLrclibRequest<T>(
    requestLabel: string,
    request: () => Promise<T>,
): Promise<T | null> {
    if (await shouldSkipLrclibRequest(requestLabel)) {
        return null;
    }

    const release = await acquireLrclibPermit();
    try {
        // Another request can start the pause while this one waits for its turn.
        if (await shouldSkipLrclibRequest(requestLabel)) {
            return null;
        }
        return await request();
    } catch (error) {
        await applyLrclibBackoffForError(error, requestLabel);
        throw error;
    } finally {
        release();
    }
}

async function resolveFromLrclib(
    artistName: string,
    trackName: string,
    duration?: number,
    albumName?: string,
): Promise<LrclibOutcome> {
    let unavailable = false;
    const durationCandidates = buildLrclibDurationCandidates(duration);
    if (durationCandidates.length > 0) {
        for (const candidateDuration of durationCandidates) {
            const result = await fetchFromLrclib(
                artistName,
                trackName,
                candidateDuration,
            );

            if (result.status === "found") return result;
            if (result.status === "unavailable") unavailable = true;
        }
    } else {
        logger.debug(
            `[Lyrics] Skipping LRCLIB lookup for "${trackName}" by "${artistName}" because duration is missing`,
        );
    }

    const search = await searchFromLrclib(artistName, trackName, albumName);
    if (search.status === "found") return search;

    // Only a complete lookup can prove that LRCLIB does not have the lyrics.
    return unavailable ? LRCLIB_UNAVAILABLE : search;
}

/**
 * Looks up LRCLIB within the total time limit. The limit includes the wait in
 * the local queue, so it says nothing about LRCLIB and starts no pause. A
 * request without an answer starts one after its own timeout.
 */
async function lookupLrclib(
    context: LyricsLookupContext & { artistName: string; trackName: string },
    logLabel: string,
): Promise<LrclibOutcome> {
    return withTimeout(
        () =>
            resolveFromLrclib(
                context.artistName,
                context.trackName,
                context.duration,
                context.albumName,
            ),
        LRCLIB_LOOKUP_TIMEOUT_MS,
        () => {
            logger.warn(
                `[Lyrics] LRCLIB lookup timed out for ${logLabel} after ${LRCLIB_LOOKUP_TIMEOUT_MS}ms`,
            );
            return LRCLIB_UNAVAILABLE;
        },
    );
}

async function getExternalLyrics(
    context: LyricsLookupContext,
    logLabel: string,
): Promise<LyricsResult> {
    const artistName = context.artistName?.trim();
    const trackName = context.trackName?.trim();

    if (!artistName || !trackName) return noLyricsResult();

    const cacheKey = buildExternalLyricsCacheKey(context);
    const cached = await getExternalLyricsFromCache(cacheKey);
    if (cached) {
        logger.debug(
            `[Lyrics] External cache hit for ${logLabel} (${artistName} - ${trackName})`,
        );
        return cached;
    }

    const outcome = await lookupLrclib(
        { ...context, artistName, trackName },
        `${logLabel} (${artistName} - ${trackName})`,
    );
    if (outcome.status === "unavailable") return noLyricsResult();

    const result =
        outcome.status === "found"
            ? toLyricsResult(outcome.lyrics, "lrclib")
            : noLyricsResult();
    await cacheExternalLyricsResult(cacheKey, result);
    return result;
}

/** A proxy can answer 200 with an error page. That is not an answer of LRCLIB. */
function assertLrclibFormat(isExpected: boolean): void {
    if (!isExpected) throw new Error("unexpected response format");
}

async function searchFromLrclib(
    artistName: string,
    trackName: string,
    albumName?: string,
): Promise<LrclibOutcome> {
    const requestLabel = `search "${trackName}" by "${artistName}"`;
    try {
        const response = await runLrclibRequest(requestLabel, async () => {
            const answer = await axios.get<LrclibResponse[]>(
                `${LRCLIB_BASE_URL}/search`,
                {
                    params: {
                        artist_name: artistName,
                        track_name: trackName,
                        ...(albumName ? { album_name: albumName } : {}),
                    },
                    headers: {
                        "User-Agent": LRCLIB_USER_AGENT,
                    },
                    timeout: 10000,
                },
            );
            assertLrclibFormat(Array.isArray(answer.data));
            return answer;
        });
        if (!response) return LRCLIB_UNAVAILABLE;

        const candidates = response.data;
        if (candidates.length === 0) {
            logger.debug(
                `[Lyrics] No LRCLIB search results for "${trackName}" by "${artistName}"`,
            );
            return LRCLIB_NOT_FOUND;
        }

        const withLyrics = candidates.filter(
            (candidate) => candidate?.syncedLyrics || candidate?.plainLyrics,
        );
        if (withLyrics.length === 0) {
            return LRCLIB_NOT_FOUND;
        }

        const best = withLyrics
            .map((candidate) => ({
                candidate,
                score: scoreLrclibCandidate(
                    candidate,
                    artistName,
                    trackName,
                    albumName,
                ),
            }))
            .sort((a, b) => b.score - a.score)[0]?.candidate;

        if (!best) {
            return LRCLIB_NOT_FOUND;
        }

        return {
            status: "found",
            lyrics: {
                syncedLyrics: best.syncedLyrics || null,
                plainLyrics: best.plainLyrics || null,
            },
        };
    } catch (error: any) {
        if (isLrclibMissStatus(error?.response?.status)) {
            logger.debug(
                `[Lyrics] No LRCLIB search match for "${trackName}" by "${artistName}"`,
            );
            return LRCLIB_NOT_FOUND;
        }

        logger.warn(
            `[Lyrics] LRCLIB search failed for "${trackName}" by "${artistName}": ${error.message}`,
        );
        return LRCLIB_UNAVAILABLE;
    }
}

/**
 * Fetch lyrics from LRCLIB API.
 * LRCLIB is free and public; we still throttle and back off on upstream pressure.
 * Duration match is attempted within ±2 seconds.
 */
async function fetchFromLrclib(
    artistName: string,
    trackName: string,
    duration: number,
): Promise<LrclibOutcome> {
    const requestLabel = `get "${trackName}" by "${artistName}" (${duration}s)`;
    try {
        const response = await runLrclibRequest(requestLabel, async () => {
            const answer = await axios.get<LrclibResponse>(
                `${LRCLIB_BASE_URL}/get`,
                {
                    params: {
                        artist_name: artistName,
                        track_name: trackName,
                        duration: duration,
                    },
                    headers: {
                        "User-Agent": LRCLIB_USER_AGENT,
                    },
                    timeout: 10000,
                },
            );
            assertLrclibFormat(
                typeof answer.data === "object" && answer.data !== null,
            );
            return answer;
        });
        if (!response) return LRCLIB_UNAVAILABLE;

        const syncedLyrics = response.data.syncedLyrics || null;
        const plainLyrics = response.data.plainLyrics || null;
        if (syncedLyrics || plainLyrics) {
            return { status: "found", lyrics: { syncedLyrics, plainLyrics } };
        }
        return LRCLIB_NOT_FOUND;
    } catch (error: any) {
        if (isLrclibMissStatus(error?.response?.status)) {
            // No lyrics found — not an error
            logger.debug(
                `[Lyrics] No lyrics found on LRCLIB for "${trackName}" by "${artistName}"`,
            );
            return LRCLIB_NOT_FOUND;
        }
        logger.warn(
            `[Lyrics] LRCLIB request failed for "${trackName}" by "${artistName}": ${error.message}`,
        );
        return LRCLIB_UNAVAILABLE;
    }
}

/** The words of synchronized lyrics whose times are not in milliseconds. */
function joinSyncText(entries: Array<{ text: string }> = []): string {
    const texts = entries.map((entry) => entry.text);
    // With line breaks in the entries, an entry can be a part of a line.
    const hasLineBreaks = texts.some((text) => /[\r\n]/.test(text));
    return texts.join(hasLineBreaks ? "" : "\n").trim();
}

/**
 * Extract embedded lyrics from an audio file's metadata tags.
 * Supports USLT (ID3v2), LYRICS (Vorbis/FLAC), and similar tags.
 */
async function extractEmbeddedLyrics(
    filePath: string,
): Promise<LyricsPayload | null> {
    const absolutePath = resolveMusicPath(filePath);
    if (!absolutePath) {
        logger.warn(
            `[Lyrics] Ignored a file outside the music folder: "${filePath}"`,
        );
        return null;
    }

    try {
        const fs = await import("fs");
        if (!fs.existsSync(absolutePath)) {
            return null;
        }

        const { lyricsToLrc, parseFile } = await import("music-metadata");
        const metadata = await parseFile(absolutePath, {
            duration: false,
            skipCovers: true,
        });

        // music-metadata exposes lyrics in common.lyrics as ILyricsTag[]
        // Each entry has: .text (plain string), .syncText (ILyricsText[]), .timeStampFormat
        const lyricsTag = metadata.common.lyrics;
        if (lyricsTag && lyricsTag.length > 0) {
            const entry = lyricsTag[0];

            // Synchronized lyrics (SYLT, or LRC text in any lyrics tag)
            const hasTimedWords = entry.syncText?.some((line) =>
                line.text.trim(),
            );
            const lrc = hasTimedWords ? lyricsToLrc(entry) : undefined;
            if (lrc) {
                return {
                    syncedLyrics: lrc,
                    plainLyrics: lrc.replace(/^\[\d+:\d{2}\.\d{3}\]/gm, ""),
                };
            }

            // Fall back to unsynchronized text (USLT / Vorbis LYRICS / MP4 ©lyr)
            const lyricsText = entry.text ?? joinSyncText(entry.syncText);
            if (lyricsText?.trim()) {
                // Check if the text is already in LRC format
                const isLrc = /\[\d{2}:\d{2}[.:]\d{2,3}\]/.test(lyricsText);

                return {
                    syncedLyrics: isLrc ? lyricsText : null,
                    plainLyrics: isLrc ? null : lyricsText,
                };
            }
        }

        return null;
    } catch (error: any) {
        logger.warn(
            `[Lyrics] Failed to extract embedded lyrics from "${filePath}": ${error.message}`,
        );
        return null;
    }
}

function isLyricsMissExpired(updatedAt: Date): boolean {
    return Date.now() - updatedAt.getTime() >= LYRICS_MISS_TTL_SECONDS * 1000;
}

/** Reads the lyrics tags of a local file and stores them. */
async function resolveEmbeddedLyrics(
    trackId: string,
    filePath: string,
): Promise<LyricsResult | null> {
    const embedded = await withTimeout(
        () => extractEmbeddedLyrics(filePath),
        EMBEDDED_LOOKUP_TIMEOUT_MS,
        () => {
            logger.warn(
                `[Lyrics] Embedded lyrics lookup timed out for track "${trackId}" after ${EMBEDDED_LOOKUP_TIMEOUT_MS}ms`,
            );
            return null;
        },
    );
    if (!embedded) return null;

    await cacheLyrics(trackId, "embedded", embedded);
    return toLyricsResult(embedded, "embedded");
}

/** Asks LRCLIB for a library track. Stores an answer, but never a failure. */
async function resolveLrclibLyrics(
    trackId: string,
    context: LyricsLookupContext & { artistName: string; trackName: string },
): Promise<LyricsResult> {
    const outcome = await lookupLrclib(context, `track "${trackId}"`);
    if (outcome.status === "unavailable") return noLyricsResult();

    if (outcome.status === "found") {
        await cacheLyrics(trackId, "lrclib", outcome.lyrics);
        return toLyricsResult(outcome.lyrics, "lrclib");
    }

    await cacheLyrics(trackId, "none", {
        syncedLyrics: null,
        plainLyrics: null,
    });
    return noLyricsResult();
}

/**
 * Get lyrics for a track using waterfall strategy:
 * 1. Use stored lyrics from the DB
 * 2. Try embedded lyrics from file tags (local files only), also after a stored miss
 * 3. Fetch from LRCLIB API, unless a stored miss is still valid
 * 4. Store lyrics and real misses in the DB, but never an LRCLIB failure
 */
export async function getLyrics(
    trackId: string,
    lookupContext?: LyricsLookupContext,
): Promise<LyricsResult> {
    const startedAt = Date.now();
    const logResult = (result: LyricsResult, origin: string) => {
        logger.debug(
            `[Lyrics] ${origin} for track "${trackId}" source=${result.source} (${Date.now() - startedAt}ms)`,
        );
        return result;
    };

    const stored = await prisma.trackLyrics.findUnique({
        where: { trackId },
    });
    if (stored && stored.source !== "none") {
        return logResult(toLyricsResult(stored, stored.source), "Cache hit");
    }
    const hasValidMiss = !!stored && !isLyricsMissExpired(stored.updatedAt);

    const track = await prisma.track.findUnique({
        where: {
            id: trackId,
            ...TRACK_VISIBLE_WHERE,
            AND: [TRACK_BROWSE_WHERE],
        },
        include: {
            album: {
                include: {
                    artist: true,
                },
            },
        },
    });

    if (track?.origin === "LOCAL" && track.filePath) {
        const embedded = await resolveEmbeddedLyrics(trackId, track.filePath);
        if (embedded) return logResult(embedded, "Embedded tags");
    }

    if (hasValidMiss) return logResult(noLyricsResult(), "Stored miss");

    if (!track) {
        const external = await getExternalLyrics(
            lookupContext || {},
            `track "${trackId}"`,
        );
        return logResult(external, "External lookup");
    }

    const result = await resolveLrclibLyrics(trackId, {
        artistName: track.album.artist.name || lookupContext?.artistName || "",
        trackName:
            track.displayTitle || track.title || lookupContext?.trackName || "",
        albumName: track.album.title || lookupContext?.albumName,
        duration:
            typeof track.duration === "number" && track.duration > 0
                ? track.duration
                : lookupContext?.duration,
    });
    return logResult(result, "LRCLIB lookup");
}

/**
 * Clear cached lyrics for a track (e.g., after re-scanning).
 * Forces a fresh lookup on next request.
 */
export async function clearLyricsCache(trackId: string): Promise<void> {
    await prisma.trackLyrics.deleteMany({
        where: { trackId },
    });
}
