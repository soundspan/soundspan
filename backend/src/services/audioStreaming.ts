import * as fs from "fs";
import { constants } from "node:os";
import { promises as fsPromises } from "fs";
import { pipeline } from "node:stream/promises";
import { Transform, type Readable } from "node:stream";
import { Request, Response } from "express";
import { logger } from "../utils/logger";
import * as path from "path";
import * as crypto from "crypto";
import ffmpeg from "fluent-ffmpeg";
import PQueue from "p-queue";
import { AppError, ErrorCode, ErrorCategory } from "../utils/errors";
import { exactBytes, numericBytes } from "../utils/recordingBytes";
import { parseRangeHeader } from "../utils/rangeParser";
import { parseFile } from "music-metadata";
import { isOriginAllowed } from "../utils/cors";
import { config } from "../config";
import { coalesceInFlightByKey } from "../utils/singleflight";
import {
    fillLocalTranscode,
    getCachedLocalTranscode,
    identifyLocalTranscode,
    readLocalSource,
    type LocalTranscode,
} from "./localTranscodeCache";
import {
    getCachedPeerTranscode,
    identifyPeerTranscode,
    publishPeerTranscode,
    type PeerTrack,
    type PeerTranscode,
} from "./federatedTranscodeCache";
import {
    evictTranscodesToTarget,
    transcodeCacheBytes,
    unlinkCacheFile,
} from "./transcodeCacheStorage";
import {
    inspectFfmpegVersion,
    resolveFfmpegBinaryPath,
} from "../utils/configValidator";

const streamLog = logger.child("AudioStreaming");
const ffmpegBinaryPath = resolveFfmpegBinaryPath(
    config.streaming.ffmpegPathOverride,
);
inspectFfmpegVersion(ffmpegBinaryPath);
ffmpeg.setFfmpegPath(ffmpegBinaryPath);

const transcodeQueue = new PQueue({ concurrency: config.transcodeConcurrency });
const inflightTranscodes = new Map<string, Promise<StreamFileInfo>>();
const inflightEvictions = new Map<string, Promise<void>>();
const inflightFederatedStreams = new Map<
    string,
    Promise<StreamFileInfo | FederatedStreamSource>
>();
const BYTES_PER_GIBIBYTE = 1024 * 1024 * 1024;
const OFFSET_TEMP_DIRECTORY = "offset-tmp";
const OFFSET_TEMP_FILE = /^soundspan-offset-[0-9a-f-]{36}\.\w+$/;
const OFFSET_TEMP_MAX_AGE_MS = 60 * 60 * 1000;
const OFFSET_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
const OFFSET_SWEEP_FILE_LIMIT = 1000;
const activeOffsetFiles = new Set<string>();
let lastOffsetSweepAt = 0;
let offsetSweepInFlight = false;
let offsetSweepPromise: Promise<void> | null = null;

function capacityBytes(gibibytes: number): bigint {
    return exactBytes(Math.floor(gibibytes * BYTES_PER_GIBIBYTE));
}

function nearCapacity(used: bigint, limit: bigint): boolean {
    return used * 10n > limit * 9n;
}

function responseRange(range: string | undefined, size: number) {
    if (range) return parseRangeHeader(range, size);
    return { ok: true as const, start: 0, end: size - 1 };
}

function setRecordingHeaders(
    req: Request,
    res: Response,
    mimeType: string,
    size: number,
    range: { start: number; end: number },
): void {
    const { start, end } = range;
    const headers: Record<string, string> = {
        "Content-Type": mimeType,
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=31536000",
        "Content-Length": String(end - start + 1),
    };
    // Credentialed playback may echo only an origin accepted by the shared CORS policy.
    const { origin } = req.headers;
    if (
        origin &&
        isOriginAllowed(origin, config.allowedOrigins, config.nodeEnv)
    ) {
        headers["Access-Control-Allow-Origin"] = origin;
        headers["Access-Control-Allow-Credentials"] = "true";
    }
    if (req.headers.range)
        headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    res.status(req.headers.range ? 206 : 200);
    res.set(headers);
}

async function removeOffsetFile(filePath: string): Promise<void> {
    try {
        await fsPromises.unlink(filePath);
    } catch {
        // Temporary-file cleanup is best effort.
    }
}

async function releaseActiveOffsetFile(filePath: string): Promise<void> {
    await removeOffsetFile(filePath);
    activeOffsetFiles.delete(filePath);
}

async function sweepStaleOffsetFiles(
    offsetTempPath: string,
    nowMs: number,
): Promise<void> {
    try {
        const entries = await fsPromises.readdir(offsetTempPath, {
            withFileTypes: true,
        });
        const cutoff = nowMs - OFFSET_TEMP_MAX_AGE_MS;
        const boundedEntries = entries.slice(0, OFFSET_SWEEP_FILE_LIMIT);
        for (const entry of boundedEntries) {
            if (!entry.isFile() || !OFFSET_TEMP_FILE.test(entry.name)) continue;
            const filePath = path.join(offsetTempPath, entry.name);
            if (activeOffsetFiles.has(filePath)) continue;
            try {
                const stats = await fsPromises.stat(filePath);
                if (stats.mtimeMs < cutoff) await fsPromises.unlink(filePath);
            } catch {
                // Cleanup tolerates concurrent removal and permission failures.
            }
        }
    } catch (issue) {
        logger.warn("Offset transcode cleanup failed:", issue);
    }
}

function startOffsetSweep(offsetTempPath: string): void {
    const nowMs = Date.now();
    const sweepIsRecent =
        lastOffsetSweepAt !== 0 &&
        nowMs - lastOffsetSweepAt <= OFFSET_SWEEP_INTERVAL_MS;
    if (offsetSweepInFlight || sweepIsRecent) return;

    lastOffsetSweepAt = nowMs;
    offsetSweepInFlight = true;
    const sweep = sweepStaleOffsetFiles(offsetTempPath, nowMs).finally(() => {
        offsetSweepInFlight = false;
        if (offsetSweepPromise === sweep) offsetSweepPromise = null;
    });
    offsetSweepPromise = sweep;
}

/** Resets process-wide offset sweep bookkeeping for deterministic tests. */
export function resetOffsetSweepStateForTests(): void {
    lastOffsetSweepAt = 0;
    offsetSweepInFlight = false;
    offsetSweepPromise = null;
    activeOffsetFiles.clear();
}

/** Waits for the current process-wide offset sweep during deterministic tests. */
export function waitForOffsetSweepForTests(): Promise<void> {
    return offsetSweepPromise ?? Promise.resolve();
}

/** Playback quality presets. Original content bypasses transcoding. */
export const QUALITY_SETTINGS = {
    original: { bitrate: null, format: null }, // No transcoding
    high: { bitrate: 320, format: "mp3" },
    medium: { bitrate: 192, format: "mp3" },
    low: { bitrate: 128, format: "mp3" },
} as const;

/** Named playback quality requested by the streaming routes. */
export type Quality = keyof typeof QUALITY_SETTINGS;

interface StreamFileInfo {
    filePath: string;
    mimeType: string;
    cleanup?: () => Promise<void>;
}

type FfmpegExecution = {
    command: ReturnType<typeof ffmpeg>;
    cachePath: string;
    trackId: string;
    quality: Quality;
    sourcePath: string;
    signal?: AbortSignal;
};

type OffsetTranscodeInput = {
    trackId: string;
    quality: Quality;
    sourcePath: string;
    temporaryPath: string;
    bitrate: number;
    format: string;
    timeOffsetSeconds: number;
    signal?: AbortSignal;
};

/** Complete peer response metadata needed to decide cache fill or passthrough. */
export interface FederatedStreamSource {
    stream: Readable;
    mimeType: string;
    status: number;
    contentLength: number | null;
    headers?: Record<string, unknown>;
}

/** Signals that an unknown-length federated cache fill crossed its byte ceiling. */
export class FederatedCacheCapacityError extends Error {
    constructor() {
        super("Federated cache fill exceeded remaining capacity");
        this.name = "FederatedCacheCapacityError";
    }
}

function createByteLimitGuard(maxBytes: number): Transform {
    let writtenBytes = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            writtenBytes += chunk.byteLength;
            if (writtenBytes > maxBytes) {
                callback(new FederatedCacheCapacityError());
                return;
            }
            callback(null, chunk);
        },
    });
}

/**
 * Resolve local and federated audio files and serve byte ranges.
 */
export class AudioStreamingService {
    private musicPath: string;
    private transcodeCachePath: string;
    private offsetTempPath: string;
    private transcodeCacheMaxGb: number;
    private evictionInterval: NodeJS.Timeout | null = null;

    constructor(
        musicPath: string,
        transcodeCachePath: string,
        transcodeCacheMaxGb: number,
    ) {
        this.musicPath = musicPath;
        this.transcodeCachePath = transcodeCachePath;
        this.offsetTempPath = path.join(
            this.transcodeCachePath,
            OFFSET_TEMP_DIRECTORY,
        );
        this.transcodeCacheMaxGb = transcodeCacheMaxGb;

        // Ensure cache directory exists
        if (!fs.existsSync(this.transcodeCachePath)) {
            fs.mkdirSync(this.transcodeCachePath, { recursive: true });
        }
        fs.mkdirSync(this.offsetTempPath, { recursive: true });
        startOffsetSweep(this.offsetTempPath);

        // Start cache eviction timer (every 6 hours)
        this.evictionInterval = setInterval(
            () => {
                this.evictCache(this.transcodeCacheMaxGb).catch((err) => {
                    logger.error("Cache eviction failed:", err);
                });
            },
            6 * 60 * 60 * 1000,
        );
    }

    /**
     * Resolve a local recording from its current filesystem metadata.
     * The catalog timestamp stays in the call signature for existing callers.
     */
    async getStreamFilePath(
        trackId: string,
        quality: Quality,
        _catalogModified: Date,
        sourceAbsolutePath: string,
        timeOffsetSeconds = 0,
        signal?: AbortSignal,
    ): Promise<StreamFileInfo> {
        if (!Object.hasOwn(QUALITY_SETTINGS, quality))
            throw this.invalidQualityError(quality);
        const source = await readLocalSource(sourceAbsolutePath);
        if (quality === "original") {
            return this.originalStreamFile(sourceAbsolutePath);
        }
        if (timeOffsetSeconds > 0) {
            return this.transcodeWithoutCache(
                trackId,
                quality,
                sourceAbsolutePath,
                timeOffsetSeconds,
                signal,
            );
        }

        const input = identifyLocalTranscode(
            {
                root: this.transcodeCachePath,
                musicRoot: this.musicPath,
                trackId,
                quality,
                sourcePath: sourceAbsolutePath,
            },
            source,
        );
        const key = path.join(input.root, input.prefix);
        return coalesceInFlightByKey(inflightTranscodes, key, () =>
            this.resolveLocalTranscode(input),
        );
    }

    private async resolveLocalTranscode(
        input: LocalTranscode,
    ): Promise<StreamFileInfo> {
        const { sourcePath, quality, trackId } = input;
        const cached = await getCachedLocalTranscode(input);
        if (cached) return { filePath: cached, mimeType: "audio/mpeg" };
        if (await this.shouldServeOriginal(sourcePath, quality))
            return this.originalStreamFile(sourcePath);

        await this.ensureTranscodeCacheCapacity();
        const { bitrate, format } = QUALITY_SETTINGS[quality];
        if (!bitrate || !format) throw this.invalidQualityError(quality);
        const filePath = await transcodeQueue.add(() =>
            fillLocalTranscode(input, (temporaryPath) =>
                this.runFfmpeg(
                    sourcePath,
                    temporaryPath,
                    bitrate,
                    format,
                    trackId,
                    quality,
                ),
            ),
        );
        return { filePath, mimeType: "audio/mpeg" };
    }

    private originalStreamFile(sourcePath: string): StreamFileInfo {
        const mimeType = this.getMimeType(sourcePath);
        logger.debug(`[AudioStreaming] Serving original: mimeType=${mimeType}`);
        return { filePath: sourcePath, mimeType };
    }

    private async shouldServeOriginal(
        sourcePath: string,
        quality: Quality,
    ): Promise<boolean> {
        const targetBitrate = QUALITY_SETTINGS[quality].bitrate;
        if (!targetBitrate) return false;
        try {
            const metadata = await parseFile(sourcePath);
            const sourceBitrate = metadata.format.bitrate
                ? Math.round(metadata.format.bitrate / 1000)
                : null;
            if (!sourceBitrate || sourceBitrate > targetBitrate) return false;
            logger.debug(
                `[STREAM] Source bitrate (${sourceBitrate}kbps) <= target (${targetBitrate}kbps), serving original`,
            );
            return true;
        } catch (error) {
            logger.warn(
                "[STREAM] Failed to read source metadata, will transcode anyway:",
                error,
            );
            return false;
        }
    }

    private async ensureTranscodeCacheCapacity(): Promise<void> {
        const used = await transcodeCacheBytes();
        if (!nearCapacity(used, capacityBytes(this.transcodeCacheMaxGb)))
            return;
        streamLog.debug(
            "Transcode cache above 90% of capacity, evicting to 80%",
        );
        await this.evictCache(this.transcodeCacheMaxGb * 0.8);
    }

    private async transcodeWithoutCache(
        trackId: string,
        quality: Quality,
        sourcePath: string,
        timeOffsetSeconds: number,
        signal?: AbortSignal,
    ): Promise<StreamFileInfo> {
        const settings = QUALITY_SETTINGS[quality];
        if (!settings.bitrate || !settings.format) {
            throw this.invalidQualityError(quality);
        }
        const temporaryPath = path.join(
            this.offsetTempPath,
            `soundspan-offset-${crypto.randomUUID()}.${settings.format}`,
        );
        activeOffsetFiles.add(temporaryPath);
        try {
            await this.enqueueOffsetTranscode({
                trackId,
                quality,
                sourcePath,
                temporaryPath,
                bitrate: settings.bitrate,
                format: settings.format,
                timeOffsetSeconds,
                signal,
            });
        } catch (issue) {
            await releaseActiveOffsetFile(temporaryPath);
            throw issue;
        }
        return {
            filePath: temporaryPath,
            mimeType: "audio/mpeg",
            cleanup: () => releaseActiveOffsetFile(temporaryPath),
        };
    }

    private async enqueueOffsetTranscode(
        input: OffsetTranscodeInput,
    ): Promise<void> {
        await transcodeQueue.add(
            () =>
                this.runFfmpeg(
                    input.sourcePath,
                    input.temporaryPath,
                    input.bitrate,
                    input.format,
                    input.trackId,
                    input.quality,
                    input.timeOffsetSeconds,
                    input.signal,
                ),
            input.signal ? { signal: input.signal } : undefined,
        );
    }

    /** Return a complete file for the current peer recording and quality. */
    async getCachedFederatedStreamFilePath(
        track: PeerTrack,
        quality: Quality,
        mimeType: string,
    ): Promise<StreamFileInfo | null> {
        const filePath = await getCachedPeerTranscode({
            ...track,
            quality,
            root: this.transcodeCachePath,
        });
        return filePath ? { filePath, mimeType } : null;
    }

    /** Caches one complete status-200 peer stream or returns it for passthrough. */
    async cacheFederatedStream(
        track: PeerTrack,
        quality: Quality,
        sourceModified: Date,
        fallbackMimeType: string,
        loadStream: () => Promise<FederatedStreamSource>,
    ): Promise<StreamFileInfo | FederatedStreamSource> {
        const cached = await this.getCachedFederatedStreamFilePath(
            track,
            quality,
            fallbackMimeType,
        );
        if (cached) return cached;
        const input = await identifyPeerTranscode({
            ...track,
            quality,
            root: this.transcodeCachePath,
        });
        const key = path.join(input.root, input.prefix);
        const pending = inflightFederatedStreams.get(key);
        if (pending) {
            const result = await pending;
            return "stream" in result ? loadStream() : result;
        }
        return coalesceInFlightByKey(inflightFederatedStreams, key, () =>
            this.doCacheFederatedStream(input, sourceModified, loadStream),
        );
    }

    private async doCacheFederatedStream(
        input: PeerTranscode,
        sourceModified: Date,
        loadStream: () => Promise<FederatedStreamSource>,
    ): Promise<StreamFileInfo | FederatedStreamSource> {
        const remainingBytes = await this.ensureFederatedCacheCapacity();
        const source = await loadStream();
        if (source.status !== 200) return source;
        if (
            source.contentLength !== null &&
            source.contentLength > remainingBytes
        )
            return source;

        const name = input.prefix + crypto.randomUUID() + ".audio";
        const cachePath = path.join(this.transcodeCachePath, name);
        const tempPath = cachePath + ".tmp-" + crypto.randomUUID();
        try {
            await pipeline(
                source.stream,
                createByteLimitGuard(remainingBytes),
                fs.createWriteStream(tempPath),
            );
            await fs.promises.rename(tempPath, cachePath);
            const winner = await publishPeerTranscode(
                input,
                name,
                sourceModified,
            );
            if (winner !== cachePath) await unlinkCacheFile(cachePath);
            return { filePath: winner, mimeType: source.mimeType };
        } catch (error) {
            await unlinkCacheFile(tempPath);
            await unlinkCacheFile(cachePath);
            throw error;
        }
    }

    private async ensureFederatedCacheCapacity(): Promise<number> {
        const limit = capacityBytes(this.transcodeCacheMaxGb);
        let used = await transcodeCacheBytes();
        if (nearCapacity(used, limit)) {
            await this.evictCache(this.transcodeCacheMaxGb * 0.8);
            used = await transcodeCacheBytes();
        }
        return used >= limit ? 0 : numericBytes(limit - used);
    }

    /** Execute one encode under the shared transcode queue and deadline. */

    private runFfmpeg(
        sourcePath: string,
        cachePath: string,
        bitrate: number,
        format: string,
        trackId: string,
        quality: Quality,
        timeOffsetSeconds = 0,
        signal?: AbortSignal,
    ): Promise<void> {
        if (signal?.aborted) {
            return Promise.reject(
                this.cancelledTranscodeIssue(trackId, quality, sourcePath),
            );
        }
        try {
            const command = this.createFfmpegCommand(
                sourcePath,
                bitrate,
                format,
                timeOffsetSeconds,
            );
            return new Promise((resolve, reject) => {
                this.observeFfmpeg(
                    {
                        command,
                        cachePath,
                        trackId,
                        quality,
                        sourcePath,
                        signal,
                    },
                    resolve,
                    reject,
                );
            });
        } catch {
            return Promise.reject(
                this.ffmpegUnavailableError(trackId, quality),
            );
        }
    }

    private observeFfmpeg(
        input: FfmpegExecution,
        resolve: () => void,
        reject: (reason?: unknown) => void,
    ): void {
        let settled = false;
        let deadline: NodeJS.Timeout | undefined;
        const finish = (): void => {
            if (deadline !== undefined) clearTimeout(deadline);
            input.signal?.removeEventListener("abort", abort);
        };
        const fail = (issue: AppError): void => {
            if (settled) return;
            settled = true;
            finish();
            reject(issue);
        };
        const terminate = (issue: AppError): void => {
            if (settled) return;
            settled = true;
            finish();
            this.terminateTranscode(
                input.command,
                input.cachePath,
                issue,
                reject,
            );
        };
        const abort = (): void =>
            terminate(
                this.cancelledTranscodeIssue(
                    input.trackId,
                    input.quality,
                    input.sourcePath,
                ),
            );
        const complete = (): void => {
            if (settled) return;
            settled = true;
            finish();
            resolve();
        };
        this.attachFfmpegHandlers(input, fail, complete);
        input.signal?.addEventListener("abort", abort, { once: true });
        if (input.signal?.aborted) {
            abort();
            return;
        }
        deadline = this.startFfmpegDeadline(input, terminate);
        try {
            input.command.save(input.cachePath);
        } catch {
            fail(this.ffmpegUnavailableError(input.trackId, input.quality));
        }
    }

    private startFfmpegDeadline(
        input: FfmpegExecution,
        terminate: (issue: AppError) => void,
    ): NodeJS.Timeout {
        return setTimeout(
            () =>
                terminate(
                    this.timedOutTranscodeIssue(
                        input.trackId,
                        input.quality,
                        input.sourcePath,
                    ),
                ),
            config.transcodeTimeoutMs,
        );
    }

    private attachFfmpegHandlers(
        input: FfmpegExecution,
        fail: (issue: AppError) => void,
        complete: () => void,
    ): void {
        input.command.on("error", (issue) => {
            fail(
                this.toFfmpegError(
                    issue,
                    input.trackId,
                    input.quality,
                    input.sourcePath,
                ),
            );
        });
        input.command.on("end", complete);
    }

    private cancelledTranscodeIssue(
        trackId: string,
        quality: Quality,
        sourcePath: string,
    ): AppError {
        return new AppError(
            ErrorCode.TRANSCODE_FAILED,
            ErrorCategory.RECOVERABLE,
            "Transcoding cancelled because the client disconnected",
            { trackId, quality, source: sourcePath },
        );
    }

    private timedOutTranscodeIssue(
        trackId: string,
        quality: Quality,
        sourcePath: string,
    ): AppError {
        return new AppError(
            ErrorCode.TRANSCODE_FAILED,
            ErrorCategory.RECOVERABLE,
            `Transcoding timed out after ${config.transcodeTimeoutMs}ms`,
            { trackId, quality, source: sourcePath },
        );
    }

    private ffmpegUnavailableError(
        trackId: string,
        quality: Quality,
    ): AppError {
        return new AppError(
            ErrorCode.FFMPEG_NOT_FOUND,
            ErrorCategory.FATAL,
            "FFmpeg not available. Please install FFmpeg to enable transcoding.",
            { trackId, quality },
        );
    }

    private createFfmpegCommand(
        sourcePath: string,
        bitrate: number,
        format: string,
        timeOffsetSeconds: number,
    ): ReturnType<typeof ffmpeg> {
        const command = ffmpeg(sourcePath);
        if (timeOffsetSeconds > 0) {
            command.inputOptions("-ss", String(timeOffsetSeconds));
        }
        return command
            .audioBitrate(bitrate)
            .audioCodec("libmp3lame")
            .format(format);
    }

    private invalidQualityError(quality: Quality): AppError {
        return new AppError(
            ErrorCode.INVALID_CONFIG,
            ErrorCategory.FATAL,
            `Invalid quality setting: ${quality}`,
        );
    }

    private terminateTranscode(
        command: { kill(signal: string): unknown },
        cachePath: string,
        issue: AppError,
        reject: (reason?: unknown) => void,
    ): void {
        try {
            command.kill("SIGKILL");
        } catch {
            // Continue cleanup when the process already exited.
        }
        fs.unlink(cachePath, () => {
            reject(issue);
        });
    }

    private toFfmpegError(
        error: Error,
        trackId: string,
        quality: Quality,
        sourcePath: string,
    ): AppError {
        const errorMessage = error.message.toLowerCase();
        if (
            errorMessage.includes("ffmpeg") &&
            errorMessage.includes("not found")
        ) {
            return new AppError(
                ErrorCode.FFMPEG_NOT_FOUND,
                ErrorCategory.FATAL,
                "FFmpeg not installed. Please install FFmpeg to enable transcoding.",
                { trackId, quality },
            );
        }
        return new AppError(
            ErrorCode.TRANSCODE_FAILED,
            ErrorCategory.RECOVERABLE,
            `Transcoding failed: ${error.message}`,
            { trackId, quality, source: sourcePath },
        );
    }

    /** Return the total encoded cache size in GiB. */
    async getCacheSize(): Promise<number> {
        return numericBytes(await transcodeCacheBytes()) / BYTES_PER_GIBIBYTE;
    }

    /** Evict the least recently used cache generations first. */
    async evictCache(targetGb: number): Promise<void> {
        const root = this.transcodeCachePath;
        const targetBytes = capacityBytes(targetGb);
        const key = JSON.stringify([root, String(targetBytes)]);
        await coalesceInFlightByKey(inflightEvictions, key, async () => {
            if ((await transcodeCacheBytes()) <= targetBytes) return;
            await evictTranscodesToTarget(root, targetBytes);
        });
    }

    /**
     * Get MIME type from file extension
     */
    getMimeType(filePath: string): string {
        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes: Record<string, string> = {
            ".mp3": "audio/mpeg",
            ".flac": "audio/flac",
            ".m4a": "audio/mp4",
            ".aac": "audio/aac",
            ".ogg": "audio/ogg",
            ".opus": "audio/opus",
            ".wav": "audio/wav",
            ".wma": "audio/x-ms-wma",
            ".ape": "audio/x-ape",
            ".wv": "audio/x-wavpack",
        };
        return mimeTypes[ext] || "audio/mpeg";
    }

    /**
     * Stream a file with Range support and an optional response pacing transform.
     * Manually handles Range requests to ensure compatibility with Firefox's strict
     * Content-Range header validation for large FLAC files.
     */
    async streamFileWithRangeSupport(
        req: Request,
        res: Response,
        filePath: string,
        mimeType: string,
        pacing?: Transform,
    ): Promise<void> {
        try {
            const stats = await fsPromises.stat(filePath);
            const fileSize = numericBytes(stats.size);
            const range = responseRange(req.headers.range, fileSize);
            if (!range.ok) {
                res.status(416).set({ "Content-Range": `bytes */${fileSize}` });
                res.end();
                return;
            }
            setRecordingHeaders(req, res, mimeType, fileSize, range);
            if (!fileSize) {
                res.end();
                return;
            }
            const stream = fs.createReadStream(filePath, {
                start: range.start,
                end: range.end,
            });
            if (pacing) await pipeline(stream, pacing, res);
            else await pipeline(stream, res);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code === "ERR_STREAM_PREMATURE_CLOSE") return;
            streamLog.error("Recording stream failed", {
                code:
                    typeof code === "string" &&
                    Object.hasOwn(constants.errno, code)
                        ? code
                        : "unknown",
            });
            if (!res.headersSent) res.status(500).end();
        }
    }

    /**
     * Cleanup resources
     */
    destroy(): void {
        if (this.evictionInterval) {
            clearInterval(this.evictionInterval);
            this.evictionInterval = null;
        }
    }
}
