import * as path from "path";
import { Readable } from "node:stream";

const mockLogger = {
    child() {
        return this;
    },
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
};

const mockFsExistsSync = jest.fn();
const mockFsMkdirSync = jest.fn();
const mockFsCreateReadStream = jest.fn();
const mockFsCreateWriteStream = jest.fn();
const mockFsStat = jest.fn();
const mockFsLstat = jest.fn();
const sourceTime = new Date("2025-01-10T00:00:00Z");
const mockFsReaddir = jest.fn();
const mockPipeline = jest.fn();
const mockFsUnlink = jest.fn();
const mockFsRename = jest.fn();
const mockFsUnlinkCallback = jest.fn(
    (_path: string, callback: (error: NodeJS.ErrnoException | null) => void) =>
        callback(null),
);

const mockPrisma = {
    track: { findUnique: jest.fn() },
    transcodedFile: {
        findFirst: jest.fn(),
        createMany: jest.fn(),
        deleteMany: jest.fn(),
        updateMany: jest.fn(),
        aggregate: jest.fn(),
        findMany: jest.fn(),
    },
};

const mockParseFile = jest.fn();
const mockParseRangeHeader = jest.fn();
const mockInspectFfmpegVersion = jest.fn(
    (_binaryPath: string) => "ffmpeg version 7.0",
);
const mockResolveFfmpegBinaryPath = jest.fn(
    (_configuredPath?: string) => "/usr/bin/ffmpeg",
);

// Mutable config mock so individual tests can exercise the ALLOWED_ORIGINS
// allowlist semantics ([] = empty → deny cross-origin in production).
const mockConfig = {
    nodeEnv: "production",
    allowedOrigins: [] as boolean | string[],
    transcodeConcurrency: 3,
    transcodeTimeoutMs: 5 * 60 * 1000,
    streaming: {
        ffmpegPathOverride: undefined as string | undefined,
    },
};

type FfmpegMode = "success" | "error" | "pending" | "throw";

type CommandStartWaiter = {
    count: number;
    resolve: () => void;
};

const ffmpegControl: {
    mode: FfmpegMode;
    errorMessage: string;
    outputPath?: string;
    lastCommand?: any;
    commands: any[];
    startWaiters: CommandStartWaiter[];
} = {
    mode: "success",
    errorMessage: "",
    commands: [],
    startWaiters: [],
};

function waitForFfmpegCommandCount(count: number): Promise<void> {
    if (ffmpegControl.commands.length >= count) {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        ffmpegControl.startWaiters.push({ count, resolve });
    });
}

function notifyFfmpegCommandStarted(): void {
    const readyWaiters = ffmpegControl.startWaiters.filter(
        ({ count }) => ffmpegControl.commands.length >= count,
    );
    ffmpegControl.startWaiters = ffmpegControl.startWaiters.filter(
        ({ count }) => ffmpegControl.commands.length < count,
    );
    readyWaiters.forEach(({ resolve }) => resolve());
}

const mockSetFfmpegPath = jest.fn();
const mockFfmpeg = jest.fn((sourcePath: string) => {
    if (ffmpegControl.mode === "throw") {
        throw new Error("ffmpeg constructor failure");
    }

    const handlers: Record<string, (...args: any[]) => any> = {};

    const command: any = {
        audioBitrate: jest.fn().mockReturnThis(),
        audioCodec: jest.fn().mockReturnThis(),
        format: jest.fn().mockReturnThis(),
        inputOptions: jest.fn().mockReturnThis(),
        kill: jest.fn().mockReturnThis(),
        on: jest.fn((event: string, handler: (...args: any[]) => any) => {
            handlers[event] = handler;
            return command;
        }),
        save: jest.fn((outputPath: string) => {
            ffmpegControl.outputPath = outputPath;

            if (ffmpegControl.mode === "error") {
                handlers.error?.(new Error(ffmpegControl.errorMessage));
            } else if (ffmpegControl.mode === "success") {
                handlers.end?.();
            }

            return command;
        }),
        __handlers: handlers,
        __sourcePath: sourcePath,
    };

    ffmpegControl.lastCommand = command;
    ffmpegControl.commands.push(command);
    notifyFfmpegCommandStarted();
    return command;
});

jest.mock("fs", () => ({
    existsSync: mockFsExistsSync,
    mkdirSync: mockFsMkdirSync,
    createReadStream: mockFsCreateReadStream,
    createWriteStream: mockFsCreateWriteStream,
    unlink: mockFsUnlinkCallback,
    promises: {
        stat: mockFsStat,
        lstat: mockFsLstat,
        readdir: mockFsReaddir,
        unlink: mockFsUnlink,
        rename: mockFsRename,
    },
}));

jest.mock("node:stream/promises", () => ({
    pipeline: mockPipeline,
}));

jest.mock("p-queue", () => {
    return class MockPQueue {
        private readonly concurrency: number;
        private pending = 0;
        private readonly waiting: Array<{
            task: () => Promise<unknown> | unknown;
            resolve: (value: unknown) => void;
            reject: (reason?: unknown) => void;
        }> = [];

        constructor(options?: { concurrency?: number }) {
            this.concurrency = options?.concurrency ?? Number.POSITIVE_INFINITY;
        }

        add<T>(task: () => Promise<T> | T): Promise<T> {
            return new Promise<T>((resolve, reject) => {
                this.waiting.push({
                    task,
                    resolve: resolve as (value: unknown) => void,
                    reject,
                });
                this.startAvailableTasks();
            });
        }

        private startAvailableTasks(): void {
            while (this.pending < this.concurrency && this.waiting.length > 0) {
                const queued = this.waiting.shift();
                if (!queued) return;

                this.pending += 1;
                Promise.resolve()
                    .then(queued.task)
                    .then(queued.resolve, queued.reject)
                    .finally(() => {
                        this.pending -= 1;
                        this.startAvailableTasks();
                    });
            }
        }
    };
});

jest.mock("../../utils/logger", () => ({
    logger: mockLogger,
}));

jest.mock("../../utils/db", () => ({
    prisma: mockPrisma,
}));

jest.mock(
    "music-metadata",
    () => ({
        parseFile: mockParseFile,
    }),
    { virtual: true },
);

jest.mock("../../utils/rangeParser", () => ({
    parseRangeHeader: mockParseRangeHeader,
}));

jest.mock("../../config", () => ({
    config: mockConfig,
}));

jest.mock("../../utils/configValidator", () => ({
    inspectFfmpegVersion: mockInspectFfmpegVersion,
    resolveFfmpegBinaryPath: mockResolveFfmpegBinaryPath,
}));

jest.mock("fluent-ffmpeg", () => ({
    __esModule: true,
    default: Object.assign(mockFfmpeg, {
        setFfmpegPath: mockSetFfmpegPath,
    }),
}));

import {
    AudioStreamingService,
    QUALITY_SETTINGS,
    resetOffsetSweepStateForTests,
    waitForOffsetSweepForTests,
} from "../audioStreaming";
import { AppError, ErrorCategory, ErrorCode } from "../../utils/errors";

const configuredFfmpegPath = mockSetFfmpegPath.mock.calls[0]?.[0];
const inspectedFfmpegPath = mockInspectFfmpegVersion.mock.calls[0]?.[0];

type MockReadStream = {
    on: jest.Mock;
    pipe: jest.Mock;
    destroy: jest.Mock;
    emit: (event: string, ...args: any[]) => void;
};

type MockResponse = {
    headersSent: boolean;
    status: jest.Mock;
    set: jest.Mock;
    end: jest.Mock;
    on: jest.Mock;
    emit: (event: string, ...args: any[]) => void;
    statusCode?: number;
};

function createMockReadStream(): MockReadStream {
    const handlers: Record<string, (...args: any[]) => void> = {};

    const stream: MockReadStream = {
        on: jest.fn((event: string, handler: (...args: any[]) => void) => {
            handlers[event] = handler;
            return stream;
        }),
        pipe: jest.fn(() => stream),
        destroy: jest.fn(),
        emit: (event: string, ...args: any[]) => {
            handlers[event]?.(...args);
        },
    };

    return stream;
}

function createMockResponse(headersSent = false): MockResponse {
    const handlers: Record<string, (...args: any[]) => void> = {};

    const response: MockResponse = {
        headersSent,
        status: jest.fn((code: number) => {
            response.statusCode = code;
            return response;
        }),
        set: jest.fn(() => response),
        end: jest.fn(() => response),
        on: jest.fn((event: string, handler: (...args: any[]) => void) => {
            handlers[event] = handler;
            return response;
        }),
        emit: (event: string, ...args: any[]) => {
            handlers[event]?.(...args);
        },
    };

    return response;
}

function binding(trackId: string) {
    return { trackId, peerId: "peer", remoteId: "remote-" + trackId };
}

async function peerGeneration(
    service: AudioStreamingService,
    id: string,
    quality: "high" | "original",
) {
    const filled = await service.cacheFederatedStream(
        binding(id),
        quality,
        sourceTime,
        "audio/flac",
        async () => ({
            stream: Readable.from(["audio"]),
            mimeType: "audio/flac",
            status: 200,
            contentLength: null,
        }),
    );
    if ("stream" in filled) throw new Error("Expected a cached generation");
    return path.basename(filled.filePath);
}

describe("AudioStreamingService", () => {
    const createdServices: AudioStreamingService[] = [];
    let setIntervalSpy: jest.SpyInstance;
    let clearIntervalSpy: jest.SpyInstance;

    function createService(maxGb = 2): AudioStreamingService {
        const service = new AudioStreamingService("/music", "/cache", maxGb);
        createdServices.push(service);
        return service;
    }

    it("selects the validated system ffmpeg binary", () => {
        expect(inspectedFfmpegPath).toBe("/usr/bin/ffmpeg");
        expect(configuredFfmpegPath).toBe("/usr/bin/ffmpeg");
    });

    beforeEach(async () => {
        await waitForOffsetSweepForTests();
        resetOffsetSweepStateForTests();
        jest.clearAllMocks();

        ffmpegControl.mode = "success";
        ffmpegControl.errorMessage = "";
        ffmpegControl.outputPath = undefined;
        ffmpegControl.lastCommand = undefined;
        ffmpegControl.commands = [];
        ffmpegControl.startWaiters = [];

        setIntervalSpy = jest
            .spyOn(global, "setInterval")
            .mockReturnValue(12345 as unknown as NodeJS.Timeout);
        clearIntervalSpy = jest
            .spyOn(global, "clearInterval")
            .mockImplementation(() => undefined);

        mockFsExistsSync.mockReturnValue(true);
        mockPrisma.track.findUnique.mockImplementation(async ({ where }) => ({
            audioHash: "current",
            fileModified: sourceTime,
            filePath: where.id.startsWith("track-concurrency-")
                ? "source-" + where.id.slice(-1) + ".flac"
                : "source.flac",
        }));
        mockFsMkdirSync.mockReturnValue(undefined);
        mockFsCreateReadStream.mockReturnValue(createMockReadStream());
        mockFsCreateWriteStream.mockReturnValue({});
        mockFsStat
            .mockReset()
            .mockImplementation(
                async (_path: string, options?: { bigint?: boolean }) =>
                    options?.bigint
                        ? {
                              size: 5000n,
                              mtimeNs:
                                  BigInt(sourceTime.getTime()) * 1_000_000n,
                              isFile: () => true,
                          }
                        : { size: 1024 },
            );
        mockFsLstat.mockResolvedValue({ size: 1024n, isFile: () => true });
        mockPrisma.transcodedFile.createMany
            .mockReset()
            .mockResolvedValue({ count: 1 });
        mockPrisma.transcodedFile.deleteMany.mockResolvedValue({ count: 1 });
        mockPrisma.transcodedFile.updateMany.mockResolvedValue({ count: 1 });
        mockPrisma.transcodedFile.aggregate.mockResolvedValue({
            _sum: { cacheSize: null },
        });
        mockFsReaddir.mockResolvedValue([]);
        mockFsUnlink.mockResolvedValue(undefined);
        mockFsRename.mockResolvedValue(undefined);
        mockFsUnlinkCallback.mockImplementation(
            (
                _path: string,
                callback: (error: NodeJS.ErrnoException | null) => void,
            ) => callback(null),
        );

        mockPrisma.transcodedFile.findFirst.mockResolvedValue(null);
        mockPrisma.transcodedFile.findMany.mockResolvedValue([]);

        mockParseFile.mockResolvedValue({ format: { bitrate: 500000 } });
        mockParseRangeHeader.mockReturnValue({ ok: true, start: 0, end: 99 });

        mockConfig.nodeEnv = "production";
        mockConfig.allowedOrigins = [];
    });

    afterEach(async () => {
        await waitForOffsetSweepForTests();
        for (const service of createdServices) {
            service.destroy();
        }
        createdServices.length = 0;

        setIntervalSpy.mockRestore();
        clearIntervalSpy.mockRestore();
    });

    describe("getStreamFilePath", () => {
        it("sweeps stale offset files from the transcode volume", async () => {
            mockFsReaddir.mockResolvedValueOnce([
                { name: "stale.mp3", isFile: () => true },
            ]);
            mockFsStat.mockResolvedValueOnce({
                size: 1024,
                mtimeMs: Date.now() - 2 * 60 * 60 * 1000,
            });

            createService();
            await waitForOffsetSweepForTests();

            expect(mockFsUnlink).toHaveBeenCalledWith(
                "/cache/offset-tmp/stale.mp3",
            );
            expect(mockFsMkdirSync).toHaveBeenCalledWith("/cache/offset-tmp", {
                recursive: true,
            });
        });

        it("does not start a second offset sweep within the interval", async () => {
            createService();
            await waitForOffsetSweepForTests();

            createService();
            await waitForOffsetSweepForTests();

            expect(mockFsReaddir).toHaveBeenCalledTimes(1);
        });

        it("does not enumerate the offset directory twice while a sweep is in flight", async () => {
            const now = Date.now();
            const dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(now);
            let releaseReaddir: (() => void) | undefined;
            mockFsReaddir.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseReaddir = () => resolve([]);
                    }),
            );

            createService();
            const firstSweep = waitForOffsetSweepForTests();
            let secondSweep = Promise.resolve();
            try {
                dateNowSpy.mockReturnValue(now + 16 * 60 * 1000);
                createService();
                secondSweep = waitForOffsetSweepForTests();

                expect(mockFsReaddir).toHaveBeenCalledTimes(1);
            } finally {
                if (!releaseReaddir) throw new Error("readdir did not start");
                releaseReaddir();
                await Promise.all([firstSweep, secondSweep]);
                dateNowSpy.mockRestore();
            }
        });

        it("attempts to remove at most 1000 entries during one sweep", async () => {
            mockFsReaddir.mockResolvedValueOnce(
                Array.from({ length: 1001 }, (_, index) => ({
                    name: `stale-${index}.mp3`,
                    isFile: () => true,
                })),
            );
            mockFsStat.mockResolvedValue({
                size: 1024,
                mtimeMs: Date.now() - 2 * 60 * 60 * 1000,
            });

            createService();
            await waitForOffsetSweepForTests();

            expect(mockFsStat).toHaveBeenCalledTimes(1000);
            expect(mockFsUnlink).toHaveBeenCalledTimes(1000);
        });

        it.each(["readdir", "stat", "unlink"] as const)(
            "absorbs rejected %s operations during an offset sweep",
            async (operation) => {
                if (operation === "readdir") {
                    mockFsReaddir.mockRejectedValueOnce(
                        new Error("readdir failed"),
                    );
                } else {
                    mockFsReaddir.mockResolvedValueOnce([
                        { name: "stale.mp3", isFile: () => true },
                    ]);
                    if (operation === "stat") {
                        mockFsStat.mockRejectedValueOnce(
                            new Error("stat failed"),
                        );
                    } else {
                        mockFsStat.mockResolvedValueOnce({
                            size: 1024,
                            mtimeMs: Date.now() - 2 * 60 * 60 * 1000,
                        });
                        mockFsUnlink.mockRejectedValueOnce(
                            new Error("unlink failed"),
                        );
                    }
                }

                expect(() => createService()).not.toThrow();
                await expect(
                    waitForOffsetSweepForTests(),
                ).resolves.toBeUndefined();
            },
        );

        it("skips an active offset file even when its mtime is stale", async () => {
            const now = Date.now();
            const dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(now);
            const service = createService();
            await waitForOffsetSweepForTests();
            ffmpegControl.mode = "pending";

            const transcode = service.getStreamFilePath(
                "track-active-offset",
                "low",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.flac",
                42,
            );
            await waitForFfmpegCommandCount(1);
            const activePath = ffmpegControl.outputPath;
            if (!activePath) throw new Error("offset output path was not set");
            mockFsReaddir.mockResolvedValueOnce([
                { name: path.basename(activePath), isFile: () => true },
            ]);
            mockFsStat.mockResolvedValueOnce({
                size: 1024,
                mtimeMs: now - 2 * 60 * 60 * 1000,
            });
            dateNowSpy.mockReturnValue(now + 16 * 60 * 1000);

            createService();
            await waitForOffsetSweepForTests();

            expect(mockFsUnlink).not.toHaveBeenCalledWith(activePath);
            ffmpegControl.commands[0].__handlers.end();
            const result = await transcode;
            await result.cleanup?.();
            dateNowSpy.mockRestore();
        });

        it("transcodes a time offset to an uncached temporary file", async () => {
            const service = createService();

            const result = await service.getStreamFilePath(
                "track-offset",
                "low",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.flac",
                42,
            );

            expect(mockPrisma.transcodedFile.findFirst).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.findMany).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.aggregate).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.createMany).not.toHaveBeenCalled();
            expect(mockParseFile).not.toHaveBeenCalled();
            expect(ffmpegControl.lastCommand.inputOptions).toHaveBeenCalledWith(
                "-ss",
                "42",
            );
            expect(ffmpegControl.lastCommand.save).toHaveBeenCalledWith(
                expect.stringMatching(
                    /^\/cache\/offset-tmp\/soundspan-offset-.*\.mp3$/,
                ),
            );
            expect(result).toEqual({
                filePath: expect.stringMatching(
                    /^\/cache\/offset-tmp\/soundspan-offset-.*\.mp3$/,
                ),
                mimeType: "audio/mpeg",
                cleanup: expect.any(Function),
            });
        });

        it("shares the bounded transcode queue with offset transcodes", async () => {
            const service = createService();
            ffmpegControl.mode = "pending";

            const transcodes = [1, 2, 3, 4].map((index) =>
                service.getStreamFilePath(
                    `track-offset-${index}`,
                    "low",
                    new Date("2025-01-01T00:00:00.000Z"),
                    `/music/source-${index}.flac`,
                    index,
                ),
            );

            await waitForFfmpegCommandCount(3);
            expect(mockFfmpeg).toHaveBeenCalledTimes(3);

            ffmpegControl.commands[0].__handlers.end();
            await waitForFfmpegCommandCount(4);
            expect(mockFfmpeg).toHaveBeenCalledTimes(4);

            ffmpegControl.commands.slice(1).forEach((command) => {
                command.__handlers.end();
            });
            const results = await Promise.all(transcodes);
            await Promise.all(results.map((result) => result.cleanup?.()));
        });

        it("kills and removes an offset transcode when its request aborts", async () => {
            const service = createService();
            const controller = new AbortController();
            ffmpegControl.mode = "pending";

            const transcode = service.getStreamFilePath(
                "track-offset-abort",
                "low",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.flac",
                42,
                controller.signal,
            );
            await waitForFfmpegCommandCount(1);

            controller.abort();

            await expect(transcode).rejects.toMatchObject({
                code: ErrorCode.TRANSCODE_FAILED,
                message: expect.stringContaining("cancelled"),
            });
            expect(ffmpegControl.commands[0].kill).toHaveBeenCalledWith(
                "SIGKILL",
            );
            expect(mockFsUnlinkCallback).toHaveBeenCalledWith(
                expect.stringMatching(
                    /^\/cache\/offset-tmp\/soundspan-offset-.*\.mp3$/,
                ),
                expect.any(Function),
            );
        });

        it("releases offset ownership after a failed transcode", async () => {
            const now = Date.now();
            const dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(now);
            const service = createService();
            await waitForOffsetSweepForTests();
            ffmpegControl.mode = "error";
            ffmpegControl.errorMessage = "encoding failed";

            try {
                await expect(
                    service.getStreamFilePath(
                        "track-offset-failure",
                        "low",
                        new Date("2025-01-01T00:00:00.000Z"),
                        "/music/source.flac",
                        42,
                    ),
                ).rejects.toMatchObject({ code: ErrorCode.TRANSCODE_FAILED });
                const temporaryPath = ffmpegControl.outputPath;
                if (!temporaryPath) {
                    throw new Error("offset output path was not set");
                }
                mockFsUnlink.mockClear();
                mockFsReaddir.mockResolvedValueOnce([
                    {
                        name: path.basename(temporaryPath),
                        isFile: () => true,
                    },
                ]);
                mockFsStat.mockResolvedValueOnce({
                    size: 1024,
                    mtimeMs: now - 2 * 60 * 60 * 1000,
                });
                dateNowSpy.mockReturnValue(now + 16 * 60 * 1000);

                createService();
                await waitForOffsetSweepForTests();

                expect(mockFsUnlink).toHaveBeenCalledWith(temporaryPath);
            } finally {
                dateNowSpy.mockRestore();
            }
        });

        it("returns source path and mime type when original quality is requested", async () => {
            const service = createService();

            const result = await service.getStreamFilePath(
                "track-1",
                "original",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.flac",
            );

            expect(result).toEqual({
                filePath: "/music/source.flac",
                mimeType: "audio/flac",
            });
            expect(mockPrisma.transcodedFile.findFirst).not.toHaveBeenCalled();
            expect(mockParseFile).not.toHaveBeenCalled();
        });

        it("reuses only a complete transcode for the observed source", async () => {
            const service = createService();
            const args = [
                "track-1",
                "high",
                new Date(0),
                "/music/source.flac",
            ] as const;
            const first = await service.getStreamFilePath(...args);
            const row =
                mockPrisma.transcodedFile.createMany.mock.calls[0][0].data;
            mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce({
                ...row,
                id: "cache-1",
                track: { filePath: "source.flac" },
                lastAccessed: sourceTime,
            });
            await expect(service.getStreamFilePath(...args)).resolves.toEqual(
                first,
            );
            expect(mockPrisma.transcodedFile.updateMany).toHaveBeenCalledWith({
                where: expect.objectContaining({
                    id: "cache-1",
                    cachePath: path.basename(first.filePath),
                }),
                data: { lastAccessed: expect.any(Date) },
            });
            expect(mockParseFile).toHaveBeenCalledTimes(1);
            expect(mockFfmpeg).toHaveBeenCalledTimes(1);
        });

        it("guards stale removal with the observed id and path", async () => {
            const service = createService();
            const stale = {
                id: "cache-stale",
                track: { filePath: "source.flac" },
                cachePath: "a".repeat(32) + ".mp3",
                cacheSize: 1024n,
                trackId: "track-2",
                quality: "high",
                sourceModified: new Date(0),
                lastAccessed: sourceTime,
            };
            mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce(stale);
            mockPrisma.transcodedFile.deleteMany.mockResolvedValueOnce({
                count: 0,
            });
            const result = await service.getStreamFilePath(
                "track-2",
                "high",
                new Date(0),
                "/music/source.flac",
            );
            expect(mockPrisma.transcodedFile.deleteMany).toHaveBeenCalledWith({
                where: expect.objectContaining({
                    id: stale.id,
                    cachePath: stale.cachePath,
                }),
            });
            expect(mockFsUnlink).not.toHaveBeenCalledWith(
                "/cache/" + stale.cachePath,
            );
            expect(result.filePath).not.toBe("/cache/" + stale.cachePath);
        });

        it("reuses a concurrent winner without keeping the losing file", async () => {
            const service = createService();
            const args = [
                "track-race",
                "high",
                new Date(0),
                "/music/source.flac",
            ] as const;
            const hit = await service.getStreamFilePath(...args);
            const data =
                mockPrisma.transcodedFile.createMany.mock.calls[0][0].data;
            mockPrisma.transcodedFile.createMany.mockImplementationOnce(
                async () => {
                    mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce({
                        ...data,
                        track: { filePath: "source.flac" },
                        id: "winner",
                        lastAccessed: sourceTime,
                    });
                    return { count: 0 };
                },
            );
            await expect(service.getStreamFilePath(...args)).resolves.toEqual(
                hit,
            );
            expect(mockFsUnlink).toHaveBeenCalledWith(
                mockFsRename.mock.calls[1][1],
            );
            expect(mockFsUnlink).not.toHaveBeenCalledWith(hit.filePath);
        });

        it("serves original file when source bitrate is below target to avoid upsampling", async () => {
            const service = createService();

            mockParseFile.mockResolvedValueOnce({
                format: { bitrate: 192000 },
            });

            const result = await service.getStreamFilePath(
                "track-3",
                "high",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.m4a",
            );

            expect(result).toEqual({
                filePath: "/music/source.m4a",
                mimeType: "audio/mp4",
            });
            expect(mockFfmpeg).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.findMany).not.toHaveBeenCalled();
        });

        it("cleans up when every competing insert loses to a vanished row", async () => {
            mockPrisma.transcodedFile.createMany.mockResolvedValue({
                count: 0,
            });
            await expect(
                createService().getStreamFilePath(
                    "track",
                    "high",
                    sourceTime,
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({ code: ErrorCode.TRANSCODE_FAILED });
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledTimes(
                2,
            );
            expect(mockFfmpeg).toHaveBeenCalledTimes(1);
            expect(mockFsUnlink).toHaveBeenCalledWith(
                mockFsRename.mock.calls[0][1],
            );
        });

        it("falls back to transcoding when metadata parsing fails", async () => {
            const service = createService();
            const evictSpy = jest
                .spyOn(service, "evictCache")
                .mockResolvedValue();

            mockParseFile.mockRejectedValueOnce(
                new Error("metadata unavailable"),
            );
            const oneGb = 1024 * 1024 * 1024;
            mockPrisma.transcodedFile.aggregate.mockResolvedValueOnce({
                _sum: { cacheSize: BigInt(Math.floor(oneGb * 1.95)) },
            });

            const result = await service.getStreamFilePath(
                "track-4",
                "high",
                new Date("2025-01-01T00:00:00.000Z"),
                "/music/source.flac",
            );

            expect(mockLogger.warn).toHaveBeenCalledWith(
                "[STREAM] Failed to read source metadata, will transcode anyway:",
                expect.any(Error),
            );
            expect(evictSpy).toHaveBeenCalledWith(1.6);
            expect(mockFfmpeg).toHaveBeenCalledWith("/music/source.flac");
            expect(result).toEqual({
                filePath: expect.stringMatching(/\.mp3$/),
                mimeType: "audio/mpeg",
            });
        });
    });
    describe("federated stream cache", () => {
        it("populates a miss through a temporary file and persists accounting", async () => {
            const service = createService();
            const loadStream = jest.fn().mockResolvedValue({
                stream: Readable.from(["peer-audio"]),
                mimeType: "audio/flac",
                status: 200,
                contentLength: null,
            });

            const result = await service.cacheFederatedStream(
                binding("fed-track-1"),
                "original",
                new Date("2026-08-15T12:00:00.000Z"),
                "audio/flac",
                loadStream,
            );
            if ("stream" in result) {
                throw new Error("Expected a completed federated cache fill");
            }

            expect(loadStream).toHaveBeenCalledTimes(1);
            expect(mockPipeline).toHaveBeenCalledWith(
                expect.any(Readable),
                expect.any(Object),
                expect.any(Object),
            );
            expect(mockFsRename).toHaveBeenCalledWith(
                expect.stringContaining(".tmp-"),
                result.filePath,
            );
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    trackId: "fed-track-1",
                    quality: "original",
                    cacheSize: 1024n,
                }),
                skipDuplicates: true,
            });
            expect(result.mimeType).toBe("audio/flac");
        });

        it("keeps the winning peer fill when a concurrent insert wins", async () => {
            const service = createService();
            const winner = await peerGeneration(service, "fed-race", "high");
            mockFsRename.mockClear();
            mockPrisma.transcodedFile.createMany.mockImplementationOnce(
                async () => {
                    mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce({
                        id: "winner",
                        cachePath: winner,
                        cacheSize: 1024n,
                        lastAccessed: sourceTime,
                    });
                    return { count: 0 };
                },
            );
            const result = await service.cacheFederatedStream(
                binding("fed-race"),
                "high",
                sourceTime,
                "audio/flac",
                async () => ({
                    stream: Readable.from(["bytes"]),
                    contentLength: null,
                    mimeType: "audio/flac",
                    status: 200,
                }),
            );
            expect(result).toEqual({
                filePath: "/cache/" + winner,
                mimeType: "audio/flac",
            });
            expect(mockFsUnlink).toHaveBeenCalledWith(
                mockFsRename.mock.calls[0][1],
            );
            expect(mockFsUnlink).not.toHaveBeenCalledWith("/cache/" + winner);
        });

        it("withdraws only its own peer file if the revision changes during publication", async () => {
            const service = createService();
            mockPrisma.transcodedFile.createMany.mockImplementationOnce(
                async () => {
                    mockPrisma.track.findUnique.mockResolvedValueOnce({
                        audioHash: "new",
                        fileModified: sourceTime,
                    });
                    return { count: 1 };
                },
            );
            await expect(
                peerGeneration(service, "fed-new", "high"),
            ).rejects.toMatchObject({
                code: ErrorCode.TRANSCODE_FAILED,
            });
            const output = mockFsRename.mock.calls[0][1];
            expect(mockPrisma.transcodedFile.deleteMany).toHaveBeenCalledWith({
                where: { cachePath: path.basename(output) },
            });
            expect(mockFsUnlink).toHaveBeenCalledWith(output);
        });

        it("rejects a peer index path outside the cache without deleting the target", async () => {
            const service = createService();
            mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce({
                id: "bad",
                cachePath: "../private.audio",
                cacheSize: 1024n,
                lastAccessed: sourceTime,
            });
            await expect(
                service.getCachedFederatedStreamFilePath(
                    binding("fed"),
                    "original",
                    "audio/flac",
                ),
            ).resolves.toBeNull();
            expect(mockFsUnlink).not.toHaveBeenCalled();
        });

        it("returns an existing federated cache entry without loading the peer", async () => {
            const service = createService();
            const name = await peerGeneration(
                service,
                "fed-track-1",
                "original",
            );
            mockPrisma.transcodedFile.findFirst.mockResolvedValueOnce({
                id: "fed-cache-1",
                cachePath: name,
                cacheSize: 1024n,
                lastAccessed: sourceTime,
            });
            const loadStream = jest.fn();

            await expect(
                service.getCachedFederatedStreamFilePath(
                    binding("fed-track-1"),
                    "original",
                    "audio/flac",
                ),
            ).resolves.toEqual({
                filePath: "/cache/" + name,
                mimeType: "audio/flac",
            });
            expect(loadStream).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.updateMany).toHaveBeenCalledWith({
                where: expect.objectContaining({
                    id: "fed-cache-1",
                    cachePath: name,
                }),
                data: { lastAccessed: expect.any(Date) },
            });
        });

        it("coalesces concurrent first requests for one track and quality", async () => {
            const service = createService();
            let release!: () => void;
            const blocked = new Promise<void>((resolve) => {
                release = resolve;
            });
            const loadStream = jest.fn(async () => {
                await blocked;
                return {
                    stream: Readable.from(["peer-audio"]),
                    mimeType: "audio/mpeg",
                    status: 200,
                    contentLength: null,
                };
            });

            const first = service.cacheFederatedStream(
                binding("fed-track-2"),
                "medium",
                new Date("2026-08-15T12:00:00.000Z"),
                "audio/mpeg",
                loadStream,
            );
            const second = service.cacheFederatedStream(
                binding("fed-track-2"),
                "medium",
                new Date("2026-08-15T12:00:00.000Z"),
                "audio/mpeg",
                loadStream,
            );
            await Promise.resolve();
            release();

            await expect(Promise.all([first, second])).resolves.toHaveLength(2);
            expect(loadStream).toHaveBeenCalledTimes(1);
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledTimes(
                1,
            );
        });

        it("returns an oversized known-length response for direct passthrough", async () => {
            const fiveBytesInGb = 5 / (1024 * 1024 * 1024);
            const service = createService(fiveBytesInGb);
            const source = {
                stream: Readable.from(["123456"]),
                mimeType: "audio/flac",
                status: 200,
                contentLength: 6,
            };

            await expect(
                service.cacheFederatedStream(
                    binding("fed-track-too-large"),
                    "original",
                    new Date("2026-08-15T12:00:00.000Z"),
                    "audio/flac",
                    async () => source,
                ),
            ).resolves.toBe(source);
            expect(mockPipeline).not.toHaveBeenCalled();
            expect(mockFsCreateWriteStream).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.createMany).not.toHaveBeenCalled();
        });

        it("gives coalesced oversized callers independent passthrough streams", async () => {
            const fiveBytesInGb = 5 / (1024 * 1024 * 1024);
            const service = createService(fiveBytesInGb);
            const firstSource = {
                stream: Readable.from(["first"]),
                mimeType: "audio/flac",
                status: 200,
                contentLength: 6,
            };
            const secondSource = {
                stream: Readable.from(["second"]),
                mimeType: "audio/flac",
                status: 200,
                contentLength: 6,
            };
            const loadStream = jest
                .fn()
                .mockResolvedValueOnce(firstSource)
                .mockResolvedValueOnce(secondSource);

            const first = service.cacheFederatedStream(
                binding("fed-track-concurrent-oversized"),
                "original",
                new Date("2026-08-15T12:00:00.000Z"),
                "audio/flac",
                loadStream,
            );
            const second = service.cacheFederatedStream(
                binding("fed-track-concurrent-oversized"),
                "original",
                new Date("2026-08-15T12:00:00.000Z"),
                "audio/flac",
                loadStream,
            );

            await expect(Promise.all([first, second])).resolves.toEqual([
                firstSource,
                secondSource,
            ]);
            expect(loadStream).toHaveBeenCalledTimes(2);
            expect(mockPrisma.transcodedFile.createMany).not.toHaveBeenCalled();
        });

        it.each([206, 416])(
            "never caches a non-complete %s response",
            async (status) => {
                const service = createService();
                const source = {
                    stream: Readable.from(["partial"]),
                    mimeType: "audio/flac",
                    status,
                    contentLength: 7,
                };

                await expect(
                    service.cacheFederatedStream(
                        binding(`fed-track-${status}`),
                        "original",
                        new Date("2026-08-15T12:00:00.000Z"),
                        "audio/flac",
                        async () => source,
                    ),
                ).resolves.toBe(source);
                expect(mockPipeline).not.toHaveBeenCalled();
                expect(
                    mockPrisma.transcodedFile.createMany,
                ).not.toHaveBeenCalled();
            },
        );

        it("aborts an unknown-length fill at remaining capacity and removes both paths", async () => {
            const fiveBytesInGb = 5 / (1024 * 1024 * 1024);
            const service = createService(fiveBytesInGb);
            mockPipeline.mockImplementationOnce(
                async (source: Readable, byteGuard: any) => {
                    for await (const chunk of source) {
                        await new Promise<void>((resolve, reject) => {
                            byteGuard._transform(
                                Buffer.isBuffer(chunk)
                                    ? chunk
                                    : Buffer.from(chunk),
                                "buffer",
                                (error: Error | null) =>
                                    error ? reject(error) : resolve(),
                            );
                        });
                    }
                },
            );

            await expect(
                service.cacheFederatedStream(
                    binding("fed-track-overflow"),
                    "original",
                    new Date("2026-08-15T12:00:00.000Z"),
                    "audio/flac",
                    async () => ({
                        stream: Readable.from(["123456"]),
                        mimeType: "audio/flac",
                        status: 200,
                        contentLength: null,
                    }),
                ),
            ).rejects.toThrow("Federated cache fill exceeded");

            const unlinkedPaths = mockFsUnlink.mock.calls.map(([value]) =>
                String(value),
            );
            expect(unlinkedPaths).toEqual([
                expect.stringContaining(".tmp-"),
                expect.stringMatching(/\.audio$/),
            ]);
            expect(mockFsRename).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.createMany).not.toHaveBeenCalled();
        });

        it("cleans both cache paths atomically when the file pipeline rejects", async () => {
            const service = createService();
            const writeFailure = new Error("cache write failed");
            mockPipeline.mockRejectedValueOnce(writeFailure);

            await expect(
                service.cacheFederatedStream(
                    binding("fed-track-write-failure"),
                    "original",
                    new Date("2026-08-15T12:00:00.000Z"),
                    "audio/flac",
                    async () => ({
                        stream: Readable.from(["peer-audio"]),
                        mimeType: "audio/flac",
                        status: 200,
                        contentLength: null,
                    }),
                ),
            ).rejects.toBe(writeFailure);

            expect(
                mockFsUnlink.mock.calls.map(([value]) => String(value)),
            ).toEqual([
                expect.stringContaining(".tmp-"),
                expect.stringMatching(/\.audio$/),
            ]);
            expect(mockFsRename).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.createMany).not.toHaveBeenCalled();
        });
    });

    describe("local encoding", () => {
        it("stages the output before storing its length and the observed file time", async () => {
            const service = createService();
            const result = await service.getStreamFilePath(
                "track-success",
                "high",
                new Date(0),
                "/music/source.flac",
            );
            expect(mockFfmpeg).toHaveBeenCalledWith("/music/source.flac");
            expect(ffmpegControl.lastCommand.audioBitrate).toHaveBeenCalledWith(
                QUALITY_SETTINGS.high.bitrate,
            );
            expect(ffmpegControl.lastCommand.audioCodec).toHaveBeenCalledWith(
                "libmp3lame",
            );
            expect(ffmpegControl.lastCommand.format).toHaveBeenCalledWith(
                "mp3",
            );
            expect(ffmpegControl.outputPath).not.toBe(result.filePath);
            expect(mockFsRename).toHaveBeenCalledWith(
                ffmpegControl.outputPath,
                result.filePath,
            );
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledWith({
                data: expect.objectContaining({
                    trackId: "track-success",
                    quality: "high",
                    cacheSize: 1024n,
                    cachePath: path.basename(result.filePath),
                    sourceModified: sourceTime,
                }),
                skipDuplicates: true,
            });
        });

        it("rejects a quality outside the available presets before encoding", async () => {
            const service = createService();
            await expect(
                Reflect.apply(service.getStreamFilePath, service, [
                    "track-invalid",
                    "unexpected",
                    new Date(0),
                    "/music/source.flac",
                ]),
            ).rejects.toMatchObject({
                code: ErrorCode.INVALID_CONFIG,
                category: ErrorCategory.FATAL,
            });
            expect(mockFfmpeg).not.toHaveBeenCalled();
        });
        it("throws fatal ffmpeg-not-found error when ffmpeg reports missing binary", async () => {
            const service = createService();
            ffmpegControl.mode = "error";
            ffmpegControl.errorMessage = "ffmpeg executable not found";

            await expect(
                service.getStreamFilePath(
                    "track-fatal",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({
                name: "AppError",
                code: ErrorCode.FFMPEG_NOT_FOUND,
                category: ErrorCategory.FATAL,
            });
        });

        it("throws recoverable transcode error for non-ffmpeg failures", async () => {
            const service = createService();
            ffmpegControl.mode = "error";
            ffmpegControl.errorMessage = "decoder crashed";

            await expect(
                service.getStreamFilePath(
                    "track-recoverable",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({
                name: "AppError",
                code: ErrorCode.TRANSCODE_FAILED,
                category: ErrorCategory.RECOVERABLE,
            });
        });

        it("throws recoverable DB error when cache record persistence fails", async () => {
            const service = createService();

            mockPrisma.transcodedFile.createMany.mockRejectedValueOnce(
                new Error("db write failed"),
            );

            await expect(
                service.getStreamFilePath(
                    "track-db",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({
                name: "AppError",
                code: ErrorCode.DB_QUERY_ERROR,
                category: ErrorCategory.RECOVERABLE,
            });
        });

        it("throws fatal ffmpeg-not-found error when ffmpeg initialization throws", async () => {
            const service = createService();
            ffmpegControl.mode = "throw";

            await expect(
                service.getStreamFilePath(
                    "track-throw",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({
                name: "AppError",
                code: ErrorCode.FFMPEG_NOT_FOUND,
                category: ErrorCategory.FATAL,
            });
        });

        it("rejects with AppError instances", async () => {
            const service = createService();
            ffmpegControl.mode = "error";
            ffmpegControl.errorMessage = "ffmpeg executable not found";

            await expect(
                service.getStreamFilePath(
                    "track-instance",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toBeInstanceOf(AppError);
        });

        it("deduplicates concurrent transcodes for the same track+quality", async () => {
            const service = createService();
            const sourceModified = new Date("2025-01-10T00:00:00.000Z");

            const p1 = service.getStreamFilePath(
                "track-dedup",
                "high",
                sourceModified,
                "/music/source.flac",
            );
            const p2 = service.getStreamFilePath(
                "track-dedup",
                "high",
                sourceModified,
                "/music/source.flac",
            );

            const [r1, r2] = await Promise.all([p1, p2]);

            expect(r1.filePath).toBe(r2.filePath);
            // ffmpeg should only be invoked once for the deduplicated pair
            const ffmpegCallsForDedup = mockFfmpeg.mock.calls.filter(
                (call: any[]) => call[0] === "/music/source.flac",
            );
            expect(ffmpegCallsForDedup).toHaveLength(1);
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledTimes(
                1,
            );
        });

        it("coalesces identical transcodes across service instances", async () => {
            const firstService = createService();
            const secondService = createService();
            const sourceModified = new Date("2025-01-10T00:00:00.000Z");
            ffmpegControl.mode = "pending";

            const first = firstService.getStreamFilePath(
                "track-shared-flight",
                "high",
                sourceModified,
                "/music/source.flac",
            );
            const second = secondService.getStreamFilePath(
                "track-shared-flight",
                "high",
                sourceModified,
                "/music/source.flac",
            );

            await waitForFfmpegCommandCount(1);
            expect(mockFfmpeg).toHaveBeenCalledTimes(1);

            ffmpegControl.commands[0].__handlers.end();
            await expect(Promise.all([first, second])).resolves.toHaveLength(2);
            expect(mockPrisma.transcodedFile.createMany).toHaveBeenCalledTimes(
                1,
            );
        });

        it("bounds concurrent transcodes across service instances", async () => {
            const firstService = createService();
            const secondService = createService();
            const sourceModified = new Date("2025-01-10T00:00:00.000Z");
            ffmpegControl.mode = "pending";

            const transcodes = [
                firstService.getStreamFilePath(
                    "track-concurrency-1",
                    "high",
                    sourceModified,
                    "/music/source-1.flac",
                ),
                secondService.getStreamFilePath(
                    "track-concurrency-2",
                    "high",
                    sourceModified,
                    "/music/source-2.flac",
                ),
                firstService.getStreamFilePath(
                    "track-concurrency-3",
                    "high",
                    sourceModified,
                    "/music/source-3.flac",
                ),
                secondService.getStreamFilePath(
                    "track-concurrency-4",
                    "high",
                    sourceModified,
                    "/music/source-4.flac",
                ),
            ];

            await waitForFfmpegCommandCount(3);
            expect(mockFfmpeg).toHaveBeenCalledTimes(3);

            ffmpegControl.commands[0].__handlers.end();
            await waitForFfmpegCommandCount(4);
            expect(mockFfmpeg).toHaveBeenCalledTimes(4);

            ffmpegControl.commands.slice(1).forEach((command) => {
                command.__handlers.end();
            });
            await expect(Promise.all(transcodes)).resolves.toHaveLength(4);
        });

        it("kills timed-out transcodes, removes partial output, and permits retry", async () => {
            const service = createService();
            const sourceModified = new Date("2025-01-10T00:00:00.000Z");
            let deadlineHandler: (() => void) | undefined;
            const setTimeoutSpy = jest
                .spyOn(global, "setTimeout")
                .mockImplementation(((handler: () => void, delay: number) => {
                    expect(delay).toBe(5 * 60 * 1000);
                    deadlineHandler = handler;
                    return 6789 as unknown as NodeJS.Timeout;
                }) as typeof setTimeout);
            ffmpegControl.mode = "pending";

            const timedOut = service.getStreamFilePath(
                "track-timeout",
                "high",
                sourceModified,
                "/music/source.flac",
            );
            await waitForFfmpegCommandCount(1);

            expect(deadlineHandler).toBeDefined();
            deadlineHandler?.();
            await expect(timedOut).rejects.toMatchObject({
                code: ErrorCode.TRANSCODE_FAILED,
                category: ErrorCategory.RECOVERABLE,
                message: expect.stringContaining("timed out"),
            });
            expect(ffmpegControl.commands[0].kill).toHaveBeenCalledWith(
                "SIGKILL",
            );
            expect(mockFsUnlinkCallback).toHaveBeenCalledWith(
                ffmpegControl.outputPath,
                expect.any(Function),
            );

            setTimeoutSpy.mockRestore();
            ffmpegControl.mode = "success";
            await expect(
                service.getStreamFilePath(
                    "track-timeout",
                    "high",
                    sourceModified,
                    "/music/source.flac",
                ),
            ).resolves.toMatchObject({
                filePath: expect.stringMatching(/\.mp3$/),
            });
            expect(mockFfmpeg).toHaveBeenCalledTimes(2);
        });

        it("removes inflight entry after transcode failure so retries work", async () => {
            const service = createService();
            ffmpegControl.mode = "error";
            ffmpegControl.errorMessage = "encoding failed";

            await expect(
                service.getStreamFilePath(
                    "track-retry",
                    "high",
                    new Date("2025-01-10T00:00:00.000Z"),
                    "/music/source.flac",
                ),
            ).rejects.toMatchObject({ name: "AppError" });

            // After failure, inflight map should be cleared so a retry can proceed
            ffmpegControl.mode = "success";

            const result = await service.getStreamFilePath(
                "track-retry",
                "high",
                new Date("2025-01-10T00:00:00.000Z"),
                "/music/source.flac",
            );

            expect(result).toBeDefined();
        });
    });

    describe("getCacheSize", () => {
        it("returns total cache size in GiB", async () => {
            const service = createService();
            const oneGb = 1024 * 1024 * 1024;

            mockPrisma.transcodedFile.aggregate.mockResolvedValueOnce({
                _sum: { cacheSize: BigInt(oneGb * 1.5) },
            });
            const size = await service.getCacheSize();
            expect(mockPrisma.transcodedFile.aggregate).toHaveBeenCalledWith({
                where: { cacheSize: { gt: 0n } },
                _sum: { cacheSize: true },
            });
            expect(size).toBeCloseTo(1.5, 10);
        });
    });

    describe("evictCache", () => {
        it("shares one eviction pass between simultaneous callers", async () => {
            const services = [createService(), createService()];
            const rows = Array.from({ length: 10 }, (_, n) => ({
                id: String(n),
                cachePath: n + ".mp3",
                cacheSize: 1n,
                lastAccessed: sourceTime,
            }));
            const retired = new Set<string>();
            const table = mockPrisma.transcodedFile;
            table.aggregate.mockImplementation(async () => ({
                _sum: { cacheSize: BigInt(rows.length - retired.size) },
            }));
            table.findMany.mockResolvedValue(rows);
            table.deleteMany.mockImplementation(async ({ where }) => {
                if (retired.has(where.id)) return { count: 0 };
                retired.add(where.id);
                return { count: 1 };
            });
            await Promise.all(
                services.map((instance) => instance.evictCache(7 / 1024 ** 3)),
            );
            expect([...retired]).toEqual(["0", "1", "2"]);
            expect(table.findMany).toHaveBeenCalledTimes(1);
        });

        it("stops at a contested row instead of evicting a newer candidate", async () => {
            const service = createService();
            const table = mockPrisma.transcodedFile;
            table.aggregate.mockResolvedValue({ _sum: { cacheSize: 2n } });
            table.findMany.mockResolvedValueOnce(
                ["first", "next"].map((id) => ({
                    id,
                    cachePath: id + ".mp3",
                    cacheSize: 1n,
                    lastAccessed: sourceTime,
                })),
            );
            table.deleteMany.mockResolvedValueOnce({ count: 0 });
            await service.evictCache(1 / 1024 ** 3);
            expect(table.deleteMany).toHaveBeenCalledTimes(1);
            expect(mockFsUnlink).not.toHaveBeenCalled();
        });

        it("does nothing when current size is already below target", async () => {
            const service = createService();
            mockPrisma.transcodedFile.aggregate.mockResolvedValueOnce({
                _sum: { cacheSize: 400_000_000n },
            });

            await service.evictCache(1);

            expect(mockPrisma.transcodedFile.findMany).not.toHaveBeenCalled();
            expect(mockPrisma.transcodedFile.deleteMany).not.toHaveBeenCalled();
        });

        it("evicts least-recently-used files until target is reached", async () => {
            const service = createService();
            const oneGb = 1024 * 1024 * 1024;
            mockPrisma.transcodedFile.aggregate.mockResolvedValue({
                _sum: { cacheSize: BigInt(2 * oneGb) },
            });

            mockPrisma.transcodedFile.findMany.mockResolvedValueOnce([
                {
                    id: "oldest",
                    cachePath: "oldest.mp3",
                    cacheSize: BigInt(oneGb / 2),
                    lastAccessed: new Date("2024-01-01T00:00:00.000Z"),
                },
                {
                    id: "older",
                    cachePath: "older.mp3",
                    cacheSize: BigInt(Math.floor(oneGb * 0.75)),
                    lastAccessed: new Date("2024-01-02T00:00:00.000Z"),
                },
                {
                    id: "newest",
                    cachePath: "newest.mp3",
                    cacheSize: BigInt(Math.floor(oneGb * 0.75)),
                    lastAccessed: new Date("2024-01-03T00:00:00.000Z"),
                },
            ]);
            mockFsUnlink
                .mockRejectedValueOnce(new Error("unlink failed"))
                .mockResolvedValueOnce(undefined);

            await service.evictCache(1);

            expect(mockFsUnlink).toHaveBeenCalledWith("/cache/oldest.mp3");
            expect(mockFsUnlink).toHaveBeenCalledWith("/cache/older.mp3");
            const deletions =
                mockPrisma.transcodedFile.deleteMany.mock.calls.map(
                    ([args]) => args.where,
                );
            expect(deletions).toEqual([
                expect.objectContaining({
                    id: "oldest",
                    cachePath: "oldest.mp3",
                    lastAccessed: expect.any(Date),
                }),
                expect.objectContaining({
                    id: "older",
                    cachePath: "older.mp3",
                    lastAccessed: expect.any(Date),
                }),
            ]);
            expect(mockPrisma.transcodedFile.findMany).toHaveBeenCalledWith(
                expect.objectContaining({
                    take: expect.any(Number),
                    orderBy: [{ lastAccessed: "asc" }, { id: "asc" }],
                }),
            );
        });
    });

    describe("getMimeType", () => {
        it("returns mapped mime type for known extensions", () => {
            const service = createService();

            expect(service.getMimeType("/music/song.FLAC")).toBe("audio/flac");
            expect(service.getMimeType("/music/song.opus")).toBe("audio/opus");
        });

        it("falls back to audio/mpeg for unknown extensions", () => {
            const service = createService();

            expect(service.getMimeType("/music/song.unknown")).toBe(
                "audio/mpeg",
            );
        });
    });

    describe("streamFileWithRangeSupport", () => {
        it("refuses inexact source sizes before sending headers", async () => {
            const size = Number.MAX_SAFE_INTEGER + 1;
            const res = createMockResponse();
            mockFsStat.mockResolvedValueOnce({ size });
            await createService().streamFileWithRangeSupport(
                { headers: {} } as any,
                res as any,
                "/private/concert.wav",
                "audio/wav",
            );
            expect(res.statusCode).toBe(500);
            expect(res.set).not.toHaveBeenCalled();
            expect(res.end).toHaveBeenCalledTimes(1);
            expect(mockFsCreateReadStream).not.toHaveBeenCalled();
            expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(
                "/private/",
            );
        });

        it("finishes a zero-length response without opening a negative range", async () => {
            const res = createMockResponse();
            mockFsStat.mockResolvedValueOnce({ size: 0 });
            await createService().streamFileWithRangeSupport(
                { headers: {} } as any,
                res as any,
                "/music/empty.wav",
                "audio/wav",
            );
            expect(res.statusCode).toBe(200);
            expect(res.set).toHaveBeenCalledWith(
                expect.objectContaining({ "Content-Length": "0" }),
            );
            expect(res.end).toHaveBeenCalledTimes(1);
            expect(mockFsCreateReadStream).not.toHaveBeenCalled();
        });
        it("streams full file with 200 when no range header is provided", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockConfig.allowedOrigins = ["https://client.example"];
            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockFsCreateReadStream.mockReturnValueOnce(stream);

            const req: any = {
                headers: {
                    origin: "https://client.example",
                },
            };
            const res = createMockResponse();

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            expect(mockParseRangeHeader).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(200);
            expect(res.set).toHaveBeenCalledWith({
                "Content-Type": "audio/flac",
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=31536000",
                "Content-Length": "1000",
                "Access-Control-Allow-Origin": "https://client.example",
                "Access-Control-Allow-Credentials": "true",
            });
            expect(mockFsCreateReadStream).toHaveBeenCalledWith(
                "/music/song.flac",
                { start: 0, end: 999 },
            );
            // pipeline() owns piping + teardown of both streams.
            expect(mockPipeline).toHaveBeenCalledWith(stream, res);
        });

        it("reflects an allowlisted origin with credentials when ALLOWED_ORIGINS is configured", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockConfig.allowedOrigins = ["https://client.example"];
            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockFsCreateReadStream.mockReturnValueOnce(stream);

            const req: any = {
                headers: {
                    origin: "https://client.example",
                },
            };
            const res = createMockResponse();

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            expect(res.set).toHaveBeenCalledWith(
                expect.objectContaining({
                    "Access-Control-Allow-Origin": "https://client.example",
                    "Access-Control-Allow-Credentials": "true",
                }),
            );
        });

        it("omits CORS headers for origins outside the configured ALLOWED_ORIGINS allowlist", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockConfig.allowedOrigins = ["https://app.example"];
            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockFsCreateReadStream.mockReturnValueOnce(stream);

            const req: any = {
                headers: {
                    origin: "https://evil.example",
                },
            };
            const res = createMockResponse();

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            const headers = res.set.mock.calls[0][0];
            expect(headers).not.toHaveProperty("Access-Control-Allow-Origin");
            expect(headers).not.toHaveProperty(
                "Access-Control-Allow-Credentials",
            );
            // The stream itself is still served; only the credentialed CORS
            // reflection is withheld.
            expect(res.status).toHaveBeenCalledWith(200);
            expect(mockPipeline).toHaveBeenCalledWith(stream, res);
        });

        it("streams requested range with 206 and Content-Range", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockParseRangeHeader.mockReturnValueOnce({
                ok: true,
                start: 100,
                end: 199,
            });
            mockFsCreateReadStream.mockReturnValueOnce(stream);

            const req: any = {
                headers: {
                    range: "bytes=100-199",
                },
            };
            const res = createMockResponse();

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            expect(mockParseRangeHeader).toHaveBeenCalledWith(
                "bytes=100-199",
                1000,
            );
            expect(res.status).toHaveBeenCalledWith(206);
            expect(res.set).toHaveBeenCalledWith({
                "Content-Type": "audio/flac",
                "Accept-Ranges": "bytes",
                "Cache-Control": "public, max-age=31536000",
                "Content-Length": "100",
                "Content-Range": "bytes 100-199/1000",
            });
            expect(mockFsCreateReadStream).toHaveBeenCalledWith(
                "/music/song.flac",
                { start: 100, end: 199 },
            );
            expect(mockPipeline).toHaveBeenCalledWith(stream, res);
        });

        it("returns 416 for invalid range header", async () => {
            const service = createService();

            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockParseRangeHeader.mockReturnValueOnce({
                ok: false,
                status: 416,
            });

            const req: any = {
                headers: {
                    range: "bytes=5000-6000",
                },
            };
            const res = createMockResponse();

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            expect(res.status).toHaveBeenCalledWith(416);
            expect(res.set).toHaveBeenCalledWith({
                "Content-Range": "bytes */1000",
            });
            expect(res.end).toHaveBeenCalledTimes(1);
            expect(mockFsCreateReadStream).not.toHaveBeenCalled();
        });

        it("handles stream read errors by returning 500 when headers are not sent", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockFsCreateReadStream.mockReturnValueOnce(stream);
            mockPipeline.mockRejectedValueOnce(
                Object.assign(new Error("cannot read /music/song.flac"), {
                    code: "EACCES",
                }),
            );

            const req: any = { headers: {} };
            const res = createMockResponse(false);

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            expect(res.status).toHaveBeenNthCalledWith(1, 200);
            expect(res.status).toHaveBeenNthCalledWith(2, 500);
            expect(res.end).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                "Recording stream failed",
                { code: "EACCES" },
            );
        });

        it("ignores client aborts (ERR_STREAM_PREMATURE_CLOSE) without logging or 500", async () => {
            const service = createService();
            const stream = createMockReadStream();

            mockFsStat.mockResolvedValueOnce({ size: 1000 });
            mockFsCreateReadStream.mockReturnValueOnce(stream);
            mockPipeline.mockRejectedValueOnce(
                Object.assign(new Error("aborted"), {
                    code: "ERR_STREAM_PREMATURE_CLOSE",
                }),
            );

            const req: any = { headers: {} };
            const res = createMockResponse(false);

            await service.streamFileWithRangeSupport(
                req,
                res as any,
                "/music/song.flac",
                "audio/flac",
            );

            // 200 set up front; the abort must not produce a 500 or an error log.
            expect(res.status).toHaveBeenCalledTimes(1);
            expect(res.status).toHaveBeenCalledWith(200);
            expect(mockLogger.error).not.toHaveBeenCalled();
        });
    });

    describe("destroy", () => {
        it("clears eviction interval exactly once", () => {
            const service = createService();

            service.destroy();
            service.destroy();

            expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
            expect(clearIntervalSpy).toHaveBeenCalledWith(
                12345 as unknown as NodeJS.Timeout,
            );
        });
    });
});
