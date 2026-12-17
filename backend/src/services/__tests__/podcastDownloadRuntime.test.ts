import { PassThrough, Readable, Writable } from "node:stream";

const originalEnv = process.env;

afterEach(() => {
    process.env = originalEnv;
    jest.resetModules();
    jest.clearAllMocks();
    jest.useRealTimers();
});

function storageMocks() {
    const storage = {
        $connect: jest.fn(async () => undefined),
        podcastEpisode: {
            findUnique: jest.fn(async () => ({
                fileSize: 1_048_576,
                podcastId: "podcast-1",
            })),
            update: jest.fn(async () => undefined),
        },
        podcastSubscription: {
            findUnique: jest.fn(async () => ({
                userId: "user-1",
                podcastId: "podcast-1",
            })),
        },
        podcastDownload: {
            count: jest.fn(async () => 0),
            findFirst: jest.fn(async () => ({
                id: "dl-1",
                userId: "user-1",
                fileSizeMb: 1,
            })),
            deleteMany: jest.fn(async () => ({ count: 1 })),
            updateMany: jest.fn(async () => ({ count: 1 })),
            findMany: jest.fn(async () => []),
            delete: jest.fn(async () => undefined),
            upsert: jest.fn(async () => undefined),
        },
    };

    return storage;
}

function databaseMocks() {
    const Prisma = {
        PrismaClientKnownRequestError: class PrismaClientKnownRequestError extends Error {
            code = "P0000";
        },
        PrismaClientRustPanicError: class PrismaClientRustPanicError extends Error {},
        PrismaClientUnknownRequestError: class PrismaClientUnknownRequestError extends Error {},
    };
    const txEpisode = jest.fn(
        async ({
            where,
        }: {
            where: { id: string };
        }): Promise<{ id: string } | null> => ({ id: where.id }),
    );
    const storage = storageMocks();
    const transaction = {
        podcastEpisode: { findUnique: txEpisode },
        podcastDownload: storage.podcastDownload,
    };
    const prisma = {
        ...storage,
        $transaction: jest.fn(
            async (operation: (tx: typeof transaction) => Promise<unknown>) =>
                operation(transaction),
        ),
    };
    jest.doMock("../../utils/db", () => ({ prisma, Prisma }));
    jest.doMock("@prisma/client", () => ({ Prisma }));
    return { Prisma, txEpisode, transaction, prisma };
}

function fileMocks() {
    const fsPromises = {
        access: jest.fn(async () => undefined),
        stat: jest.fn(async () => ({ size: 1_048_576 })),
        unlink: jest.fn(async () => undefined),
        mkdir: jest.fn(async () => undefined),
        rename: jest.fn(async () => undefined),
        constants: { F_OK: 0 },
    };
    const fsModule = { createWriteStream: jest.fn(writableFile) };
    jest.doMock("fs/promises", () => fsPromises);
    jest.doMock("fs", () => fsModule);
    return { fsPromises, fsModule };
}

function networkMocks() {
    const axiosGet = jest.fn(async () => mediaResponse(new PassThrough(), "0"));
    const lookup = jest.fn(async () => [
        { address: "93.184.216.34", family: 4 },
    ]);
    jest.doMock("axios", () => ({
        __esModule: true,
        default: { get: axiosGet },
        get: axiosGet,
    }));
    jest.doMock("dns/promises", () => ({ lookup }));
    return { axiosGet, lookup };
}

function setupPodcastDownloadMocks() {
    const logger = {
        debug: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
    };
    logger.child.mockReturnValue(logger);

    jest.doMock("../../utils/logger", () => ({ logger }));
    jest.doMock("../../config", () => ({
        config: {
            music: {
                transcodeCachePath: "/music/.soundspan/transcodes",
            },
        },
    }));
    return {
        ...databaseMocks(),
        ...fileMocks(),
        ...networkMocks(),
        logger,
    };
}

function mockImmediateTimers() {
    return jest.spyOn(global, "setTimeout").mockImplementation(((
        handler: () => void,
        timeout?: number,
    ) => {
        if (typeof handler === "function" && (timeout ?? 0) < 120_000) {
            handler();
        }
        return {
            unref: jest.fn(),
            refresh: jest.fn(),
        } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
}

function mediaResponse(data: Readable, length = "3") {
    return { status: 200, headers: { "content-length": length }, data };
}

function createSuccessfulDownloadResponse(onComplete?: () => void) {
    const body = Readable.from([Buffer.from("abc")]);
    if (onComplete) body.once("end", onComplete);
    return mediaResponse(body);
}

function mockUncachedThreeByteEpisodes(
    mocks: ReturnType<typeof setupPodcastDownloadMocks>,
): void {
    mocks.fsPromises.access.mockRejectedValue(new Error("not found"));
    (mocks.fsPromises.stat as jest.Mock).mockImplementation(
        async (targetPath: string) =>
            targetPath.endsWith(".tmp") ? { size: 3 } : { size: 1_048_576 },
    );
    (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue({
        fileSize: 3,
        podcastId: "podcast-1",
    });
}

function mockControlledSuccessfulDownloads(
    mocks: ReturnType<typeof setupPodcastDownloadMocks>,
) {
    let active = 0;
    let completed = 0;
    let peak = 0;
    let releaseDownloads = () => {};
    const releaseGate = new Promise<void>((resolve) => {
        releaseDownloads = resolve;
    });

    mockUncachedThreeByteEpisodes(mocks);
    (mocks.axiosGet as jest.Mock).mockImplementation(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await releaseGate;
        return createSuccessfulDownloadResponse(() => {
            active -= 1;
            completed += 1;
        });
    });

    return {
        getCompleted: () => completed,
        getPeak: () => peak,
        releaseDownloads,
    };
}

async function waitForCount(
    readCount: () => number,
    expected: number,
): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
        if (readCount() === expected) return;
        await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`Timed out waiting for count ${expected}`);
}

function privateInputsLogged(
    mocks: ReturnType<typeof setupPodcastDownloadMocks>,
) {
    const { debug, warn, error } = mocks.logger;
    return JSON.stringify([
        debug.mock.calls,
        warn.mock.calls,
        error.mock.calls,
    ]).includes("private-fixture");
}

function writableFile() {
    return new Writable({
        write(_chunk, _encoding, complete) {
            complete();
        },
    });
}

function streamFixture(length = "3", writer = writableFile()) {
    const mocks = setupPodcastDownloadMocks();
    mockUncachedThreeByteEpisodes(mocks);
    const body = new PassThrough();
    mocks.axiosGet
        .mockResolvedValueOnce(mediaResponse(body, length))
        .mockResolvedValueOnce(createSuccessfulDownloadResponse());
    mocks.fsModule.createWriteStream.mockReturnValueOnce(writer);
    return { mocks, body, writer };
}

async function startTransfer() {
    const downloads = await import("../podcastDownload");
    expect(
        downloads.downloadInBackground(
            "episode-stream",
            "https://example.com/stream.mp3",
            "listener",
        ),
    ).toBe(true);
    return downloads;
}

async function expectSuccessfulRetry(
    mocks: ReturnType<typeof setupPodcastDownloadMocks>,
    downloads: typeof import("../podcastDownload"),
) {
    await waitForCount(() => mocks.axiosGet.mock.calls.length, 2);
    await downloads.drainAutoCacheDownloadQueue();
    expect(mocks.axiosGet).toHaveBeenCalledTimes(2);
    expect(mocks.fsPromises.rename).toHaveBeenCalledTimes(1);
    expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
    expect(downloads.isDownloading("episode-stream")).toBe(false);
    expect(downloads.getDownloadProgress("episode-stream")).toBeNull();
    expect(privateInputsLogged(mocks)).toBe(false);
}

describe("podcast download stream lifecycle", () => {
    it.each(["source", "destination", "error", "aborted"] as const)(
        "retries a premature stream failure (%s) without waiting for the idle timer",
        async (side) => {
            const { mocks, body, writer } = streamFixture();
            const timers = mockImmediateTimers();
            try {
                const downloads = await startTransfer();
                await waitForCount(
                    () => Number(body.readableFlowing === true),
                    1,
                );
                body.write("a");
                if (side === "source") body.destroy();
                if (side === "destination") writer.destroy();
                if (side === "aborted") body.emit("aborted");
                if (side === "error")
                    body.destroy(new Error("private-fixture-stream"));
                await expectSuccessfulRetry(mocks, downloads);
                expect(body.destroyed).toBe(true);
                expect(writer.destroyed).toBe(true);
            } finally {
                timers.mockRestore();
            }
        },
    );

    it("releases the response if opening the temporary file throws", async () => {
        const { mocks, body } = streamFixture();
        const timers = mockImmediateTimers();
        mocks.fsModule.createWriteStream
            .mockReset()
            .mockImplementationOnce(() => {
                throw new Error("private-fixture-open");
            });
        mocks.fsModule.createWriteStream.mockImplementation(writableFile);
        try {
            const downloads = await startTransfer();
            await expectSuccessfulRetry(mocks, downloads);
            expect(body.destroyed).toBe(true);
        } finally {
            timers.mockRestore();
        }
    });

    it("observes a failed response while persisting the episode size", async () => {
        const { mocks, body } = streamFixture();
        const timers = mockImmediateTimers();
        mocks.prisma.podcastEpisode.findUnique.mockResolvedValue({
            fileSize: 0,
            podcastId: "podcast-1",
        });
        mocks.prisma.podcastEpisode.update.mockImplementationOnce(async () => {
            body.destroy(new Error("private-fixture-early"));
            await new Promise<void>((resolve) => setImmediate(resolve));
            return undefined;
        });
        try {
            const downloads = await startTransfer();
            await expectSuccessfulRetry(mocks, downloads);
            expect(body.destroyed).toBe(true);
        } finally {
            timers.mockRestore();
        }
    });

    it("rejects a failed final write before publishing the file", async () => {
        const timers = mockImmediateTimers();
        const writer = new Writable({
            write(_data, _encoding, done) {
                done();
            },
            final(done) {
                done(new Error("private-fixture-final"));
            },
        });
        const { mocks, body } = streamFixture("3", writer);
        try {
            const downloads = await startTransfer();
            body.end("abc");
            await expectSuccessfulRetry(mocks, downloads);
            expect(writer.writableFinished).toBe(false);
        } finally {
            timers.mockRestore();
        }
    });

    it("waits for the file descriptor to close before publishing", async () => {
        let close: (() => void) | undefined;
        const writer = new Writable({
            write(_data, _encoding, done) {
                done();
            },
            destroy(error, done) {
                close = () => done(error);
            },
        });
        const { mocks, body } = streamFixture("3", writer);
        const downloads = await startTransfer();
        body.end("abc");
        try {
            await waitForCount(() => Number(!!close), 1);
            expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
            expect(downloads.isDownloading("episode-stream")).toBe(true);
        } finally {
            close?.();
        }
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.fsPromises.rename).toHaveBeenCalledTimes(1);
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
    });

    it("releases failed response bodies and omits upstream details on every attempt", async () => {
        const mocks = setupPodcastDownloadMocks();
        const timers = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        const destroy = jest.fn();
        mocks.axiosGet.mockImplementation(async () => {
            throw Object.assign(new Error("private-fixture-upstream"), {
                response: { status: 503, data: { destroy } },
            });
        });
        try {
            const downloads = await import("../podcastDownload");
            expect(
                downloads.downloadInBackground(
                    "private-fixture-episode",
                    "https://audio.example/private-fixture.mp3",
                    "private-fixture-user",
                ),
            ).toBe(true);
            await downloads.drainAutoCacheDownloadQueue();
            expect(mocks.axiosGet).toHaveBeenCalledTimes(3);
            expect(destroy).toHaveBeenCalledTimes(3);
            expect(privateInputsLogged(mocks)).toBe(false);
            expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
        } finally {
            timers.mockRestore();
        }
    });

    it("keeps episode references out of normal cache and download diagnostics", async () => {
        const mocks = setupPodcastDownloadMocks();
        const downloads = await import("../podcastDownload");
        const id = "private-fixture-episode";
        expect(await downloads.getCachedFilePath(id)).toBeTruthy();
        mockUncachedThreeByteEpisodes(mocks);
        (mocks.axiosGet as jest.Mock).mockResolvedValue(
            createSuccessfulDownloadResponse(),
        );
        expect(
            downloads.downloadInBackground(
                id,
                "https://audio.example/a.mp3",
                "listener",
            ),
        ).toBe(true);
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
        expect(privateInputsLogged(mocks)).toBe(false);
    });

    it.each([
        { "content-encoding": "gzip" },
        { "content-encoding": "identity, gzip" },
        { "content-range": "bytes 0-2/12" },
        { "content-range": "bytes 2-4/5" },
        { "content-range": "bytes 0-2/*" },
        { "content-range": "nonsense" },
    ])("discards an unusable full response with %o", async (headers) => {
        const mocks = setupPodcastDownloadMocks();
        const timers = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        const replies = Array.from({ length: 3 }, () =>
            createSuccessfulDownloadResponse(),
        );
        for (const response of replies) {
            Object.assign(response.headers, headers);
            mocks.axiosGet.mockResolvedValueOnce(response);
        }
        try {
            const downloads = await import("../podcastDownload");
            downloads.downloadInBackground(
                "episode",
                "https://audio.example/x",
                "user",
            );
            await downloads.drainAutoCacheDownloadQueue();
            expect(mocks.axiosGet).toHaveBeenCalledTimes(3);
            for (const { data } of replies) {
                expect(data.destroyed).toBe(true);
                expect(data.readableDidRead).toBe(false);
            }
            expect(mocks.fsModule.createWriteStream).not.toHaveBeenCalled();
            expect(mocks.prisma.podcastEpisode.update).not.toHaveBeenCalled();
            expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
        } finally {
            timers.mockRestore();
        }
    });

    it("accepts an explicit identity reply covering the entire episode", async () => {
        const mocks = setupPodcastDownloadMocks();
        mockUncachedThreeByteEpisodes(mocks);
        const response = createSuccessfulDownloadResponse();
        Object.assign(response.headers, {
            "content-encoding": "Identity",
            "content-range": "bytes 0-2/3",
        });
        (mocks.axiosGet as jest.Mock).mockResolvedValue(response);
        const downloads = await import("../podcastDownload");
        downloads.downloadInBackground(
            "episode",
            "https://audio.example/x",
            "user",
        );
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
    });

    it("releases an unsolicited partial response before caching a full retry", async () => {
        const mocks = setupPodcastDownloadMocks();
        const timers = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        const partial = {
            ...createSuccessfulDownloadResponse(),
            status: 206,
        };
        (mocks.axiosGet as jest.Mock)
            .mockResolvedValueOnce(partial)
            .mockResolvedValueOnce(createSuccessfulDownloadResponse());
        try {
            const downloads = await import("../podcastDownload");
            downloads.downloadInBackground(
                "episode",
                "https://audio.example/a.mp3",
                "listener",
            );
            await downloads.drainAutoCacheDownloadQueue();
            expect(partial.data.destroyed).toBe(true);
            expect(partial.data.readableDidRead).toBe(false);
            expect(mocks.axiosGet).toHaveBeenCalledTimes(2);
            expect(mocks.fsPromises.rename).toHaveBeenCalledTimes(1);
        } finally {
            timers.mockRestore();
        }
    });

    it.each(["3e0", "+3", "0x3", " 3 "])(
        "rejects non-decimal Content-Length %p before writing",
        async (raw) => {
            const mocks = setupPodcastDownloadMocks();
            mockUncachedThreeByteEpisodes(mocks);
            const response = createSuccessfulDownloadResponse();
            response.headers["content-length"] = raw;
            (mocks.axiosGet as jest.Mock).mockResolvedValue(response);

            const downloads = await import("../podcastDownload");
            downloads.downloadInBackground(
                "episode",
                "https://audio.example/a.mp3",
                "listener",
            );
            await downloads.drainAutoCacheDownloadQueue();
            expect(mocks.axiosGet).toHaveBeenCalledTimes(1);
            expect(response.data.destroyed).toBe(true);
            expect(mocks.fsModule.createWriteStream).not.toHaveBeenCalled();
            expect(mocks.prisma.podcastEpisode.update).not.toHaveBeenCalled();
        },
    );
});

describe("podcast download cache and queue", () => {
    it("validates a cached podcast file and updates access metadata", async () => {
        const mocks = setupPodcastDownloadMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cachedPath = await podcastDownload.getCachedFilePath("episode-1");

        expect(cachedPath).toBe(
            "/music/.soundspan/podcast-audio/episode-1.mp3",
        );
        expect(mocks.fsPromises.access).toHaveBeenCalled();
        expect(mocks.prisma.podcastEpisode.findUnique).toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.findFirst).toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.updateMany).toHaveBeenCalled();
    });

    it("rejects traversal episode IDs before database or filesystem access", async () => {
        const mocks = setupPodcastDownloadMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        await expect(
            podcastDownload.getCachedFilePath("../../outside/target"),
        ).resolves.toBeNull();

        expect(mocks.prisma.podcastEpisode.findUnique).not.toHaveBeenCalled();
        expect(mocks.fsPromises.access).not.toHaveBeenCalled();
        expect(mocks.fsPromises.unlink).not.toHaveBeenCalled();
    });

    it("rejects traversal episode IDs before starting a background download", async () => {
        const mocks = setupPodcastDownloadMocks();

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        podcastDownload.downloadInBackground(
            "../outside",
            "https://example.com/outside.mp3",
            "user-1",
        );
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(mocks.prisma.podcastEpisode.findUnique).not.toHaveBeenCalled();
        expect(mocks.fsPromises.mkdir).not.toHaveBeenCalled();
        expect(mocks.axiosGet).not.toHaveBeenCalled();
    });

    it("checks episode and subscription ownership before filesystem access", async () => {
        const mocks = setupPodcastDownloadMocks();
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue(
            {
                fileSize: 1_048_576,
                podcastId: "podcast-1",
            },
        );
        (
            mocks.prisma.podcastSubscription.findUnique as jest.Mock
        ).mockResolvedValue(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        await expect(
            podcastDownload.getCachedFilePath("episode-unsubscribed"),
        ).resolves.toBeNull();

        expect(mocks.prisma.podcastSubscription.findUnique).toHaveBeenCalled();
        expect(mocks.fsPromises.access).not.toHaveBeenCalled();
        expect(mocks.fsPromises.unlink).not.toHaveBeenCalled();
    });

    it("does not start a download for a user without a podcast subscription", async () => {
        const mocks = setupPodcastDownloadMocks();
        (
            mocks.prisma.podcastSubscription.findUnique as jest.Mock
        ).mockResolvedValue(null);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        podcastDownload.downloadInBackground(
            "episode-unsubscribed-download",
            "https://example.com/unsubscribed.mp3",
            "user-2",
        );
        for (let index = 0; index < 4; index += 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(mocks.fsPromises.mkdir).not.toHaveBeenCalled();
        expect(mocks.fsPromises.access).not.toHaveBeenCalled();
        expect(mocks.axiosGet).not.toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
    });

    it("does not touch cache files for missing episodes", async () => {
        const mocks = setupPodcastDownloadMocks();
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue(
            null,
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        await expect(
            podcastDownload.getCachedFilePath("episode-missing"),
        ).resolves.toBeNull();

        expect(mocks.fsPromises.access).not.toHaveBeenCalled();
        expect(mocks.fsPromises.unlink).not.toHaveBeenCalled();
    });

    it("cleans expired cache records and computes cache stats", async () => {
        const mocks = setupPodcastDownloadMocks();
        const setTimeoutSpy = mockImmediateTimers();
        (mocks.prisma.podcastDownload.findMany as jest.Mock)
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockResolvedValueOnce([
                {
                    id: "d1",
                    localPath: "/music/.soundspan/podcast-audio/old-1.mp3",
                    fileSizeMb: 12.5,
                    lastAccessedAt: new Date("2025-01-01T00:00:00.000Z"),
                },
                {
                    id: "d2",
                    localPath: "/music/.soundspan/podcast-audio/old-2.mp3",
                    fileSizeMb: 7.5,
                    lastAccessedAt: new Date("2025-01-02T00:00:00.000Z"),
                },
            ])
            .mockResolvedValueOnce([
                {
                    fileSizeMb: 4.2,
                    downloadedAt: new Date("2025-02-01T00:00:00.000Z"),
                },
                {
                    fileSizeMb: 5.8,
                    downloadedAt: new Date("2025-02-02T00:00:00.000Z"),
                },
            ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");

        const cleanup = await podcastDownload.cleanupExpiredCache();
        expect(cleanup).toEqual({ deleted: 2, freedMb: 20 });
        expect(mocks.prisma.$connect).toHaveBeenCalledTimes(1);
        expect(mocks.fsPromises.unlink).toHaveBeenCalledTimes(2);
        expect(mocks.prisma.podcastDownload.delete).toHaveBeenCalledTimes(2);

        const stats = await podcastDownload.getCacheStats();
        expect(stats.totalFiles).toBe(2);
        expect(stats.totalSizeMb).toBe(10);
        expect(stats.oldestFile).toEqual(new Date("2025-02-01T00:00:00.000Z"));
        setTimeoutSpy.mockRestore();
    });

    function cachedDownload() {
        const mocks = setupPodcastDownloadMocks();
        mockUncachedThreeByteEpisodes(mocks);
        mocks.axiosGet.mockImplementation(async () =>
            createSuccessfulDownloadResponse(),
        );
        const service =
            jest.requireActual<typeof import("../podcastDownload")>(
                "../podcastDownload",
            );
        const start = () =>
            service.downloadInBackground(
                "owned",
                "https://example.com/audio",
                "user-1",
            );
        return { ...mocks, service, start };
    }

    it("keeps its reservation while the worker checks cached metadata", async () => {
        const { service, start, prisma, axiosGet } = cachedDownload();
        let duplicate: boolean | undefined;
        let active: boolean | undefined;
        prisma.podcastDownload.findFirst.mockImplementationOnce(async () => {
            active = service.isDownloading("owned");
            duplicate = start();
            return { id: "cached", userId: "user-1", fileSizeMb: 1 };
        });
        expect(start()).toBe(true);
        await service.drainAutoCacheDownloadQueue();
        expect({ active, duplicate }).toEqual({
            active: true,
            duplicate: false,
        });
        expect(axiosGet).toHaveBeenCalledTimes(1);
        expect(service.isDownloading("owned")).toBe(false);
    });

    it.each(["shared", "unknown"])(
        "keeps a %s file after refused publication",
        async (state) => {
            const { service, start, prisma, txEpisode, fsPromises } =
                cachedDownload();
            txEpisode.mockResolvedValueOnce(null);
            const count = prisma.podcastDownload.count;
            if (state === "shared") count.mockResolvedValueOnce(1);
            else count.mockRejectedValueOnce(new Error("offline"));
            expect(start()).toBe(true);
            await service.drainAutoCacheDownloadQueue();
            expect(count).toHaveBeenCalledWith({
                where: { episodeId: "owned" },
            });
            expect(fsPromises.unlink).not.toHaveBeenCalledWith(
                (fsPromises.rename as jest.Mock).mock.calls[0][1],
            );
        },
    );

    it("uses the same subscribed episode at publication without repeating the transfer", async () => {
        const { service, start, prisma, txEpisode, axiosGet, fsPromises } =
            cachedDownload();
        txEpisode.mockResolvedValueOnce(null);
        expect(start()).toBe(true);
        await service.drainAutoCacheDownloadQueue();
        expect(fsPromises.unlink).toHaveBeenCalledWith(
            (fsPromises.rename as jest.Mock).mock.calls[0][1],
        );
        expect(txEpisode).toHaveBeenCalledWith({
            where: {
                id: "owned",
                podcastId: "podcast-1",
                podcast: { subscriptions: { some: { userId: "user-1" } } },
            },
            select: { id: true },
        });
        expect(prisma.podcastDownload.upsert).not.toHaveBeenCalled();
        expect(axiosGet).toHaveBeenCalledTimes(1);
        expect(service.getDownloadProgress("owned")).toBeNull();
    });

    it("reports failed cleanup without masking a refused save", async () => {
        const { service, start, txEpisode, fsPromises, logger } =
            cachedDownload();
        txEpisode.mockResolvedValueOnce(null);
        fsPromises.unlink
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error("private-fixture"));
        expect(start()).toBe(true);
        await service.drainAutoCacheDownloadQueue();
        expect(logger.warn).toHaveBeenCalledWith(
            "Could not remove unpublished episode",
        );
        expect(logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "authorization" },
        );
    });

    it("removes a published file if authorization lookup fails before the write", async () => {
        const { service, start, txEpisode, prisma, fsPromises, logger } =
            cachedDownload();
        txEpisode.mockRejectedValueOnce(new Error("failed read"));
        expect(start()).toBe(true);
        await service.drainAutoCacheDownloadQueue();
        expect(prisma.podcastDownload.upsert).not.toHaveBeenCalled();
        expect(fsPromises.unlink).toHaveBeenCalledWith(
            (fsPromises.rename as jest.Mock).mock.calls[0][1],
        );
        expect(logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "metadata" },
        );
    });

    it("never replays an uncertain metadata commit or the file transfer", async () => {
        const {
            service,
            start,
            prisma,
            transaction,
            axiosGet,
            fsPromises,
            logger,
        } = cachedDownload();
        prisma.$transaction.mockImplementationOnce(async (operation) => {
            await operation(transaction);
            throw new Error("Connection reset private-fixture");
        });
        expect(start()).toBe(true);
        await service.drainAutoCacheDownloadQueue();
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
        expect(prisma.$connect).not.toHaveBeenCalled();
        expect(axiosGet).toHaveBeenCalledTimes(1);
        expect(fsPromises.rename).toHaveBeenCalledTimes(1);
        expect(fsPromises.unlink).not.toHaveBeenCalledWith(
            (fsPromises.rename as jest.Mock).mock.calls[0][1],
        );
        expect(logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "metadata" },
        );
        expect(JSON.stringify(logger.error.mock.calls)).not.toContain(
            "private-fixture",
        );
    });

    it("shares one retry budget across serialization aborts and lost query connections", async () => {
        const { service, start, prisma, axiosGet, fsPromises } =
            cachedDownload();
        prisma.podcastDownload.upsert
            .mockRejectedValueOnce({ code: "P2034" })
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockRejectedValueOnce({ code: "40001" });
        const timers = mockImmediateTimers();
        try {
            expect(start()).toBe(true);
            await service.drainAutoCacheDownloadQueue();
            expect(prisma.$transaction).toHaveBeenCalledTimes(3);
            expect(prisma.$connect).toHaveBeenCalledTimes(1);
            expect(prisma.podcastDownload.upsert).toHaveBeenCalledTimes(3);
            expect(axiosGet).toHaveBeenCalledTimes(1);
            expect(fsPromises.rename).toHaveBeenCalledTimes(1);
            expect(service.isDownloading("owned")).toBe(false);
        } finally {
            timers.mockRestore();
        }
    });

    it("starts a single in-flight background download per episode", async () => {
        const mocks = setupPodcastDownloadMocks();
        mocks.fsPromises.access.mockRejectedValue(new Error("not found"));
        (mocks.axiosGet as jest.Mock).mockImplementation(
            () => new Promise(() => undefined),
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");

        expect(podcastDownload.isDownloading("episode-2")).toBe(false);
        expect(podcastDownload.getDownloadProgress("episode-2")).toBeNull();

        podcastDownload.downloadInBackground(
            "episode-2",
            "https://example.com/episode-2.mp3",
            "user-1",
        );
        podcastDownload.downloadInBackground(
            "episode-2",
            "https://example.com/episode-2.mp3",
            "user-1",
        );

        await new Promise<void>((resolve) => setImmediate(resolve));
        await new Promise<void>((resolve) => setImmediate(resolve));

        const inFlight = podcastDownload.isDownloading("episode-2");
        expect(typeof inFlight).toBe("boolean");
        if (inFlight) {
            expect(podcastDownload.getDownloadProgress("episode-2")).toEqual({
                progress: 0,
                downloading: true,
            });
        }
        expect(mocks.axiosGet).toHaveBeenCalledTimes(1);
    });

    it("limits auto-cache download concurrency across queued episodes", async () => {
        const mocks = setupPodcastDownloadMocks();
        const controls = mockControlledSuccessfulDownloads(mocks);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const { concurrency } =
            podcastDownload.getAutoCacheDownloadQueueState();
        const episodeCount = concurrency + 2;

        for (let index = 0; index < episodeCount; index += 1) {
            expect(
                podcastDownload.downloadInBackground(
                    `episode-queued-${index}`,
                    `https://example.com/episode-queued-${index}.mp3`,
                    "user-1",
                ),
            ).toBe(true);
        }

        await waitForCount(
            () => (mocks.axiosGet as jest.Mock).mock.calls.length,
            concurrency,
        );
        expect(controls.getPeak()).toBe(concurrency);

        controls.releaseDownloads();
        await podcastDownload.drainAutoCacheDownloadQueue();

        expect(controls.getPeak()).toBe(concurrency);
        expect(controls.getCompleted()).toBe(episodeCount);
    });

    it("rejects auto-cache work deterministically when queue capacity is full", async () => {
        const mocks = setupPodcastDownloadMocks();
        const controls = mockControlledSuccessfulDownloads(mocks);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const initialState = podcastDownload.getAutoCacheDownloadQueueState();
        const admittedCount = initialState.concurrency + initialState.capacity;

        for (let index = 0; index < admittedCount; index += 1) {
            expect(
                podcastDownload.downloadInBackground(
                    `episode-capacity-${index}`,
                    `https://example.com/episode-capacity-${index}.mp3`,
                    "user-1",
                ),
            ).toBe(true);
        }
        await waitForCount(
            () => (mocks.axiosGet as jest.Mock).mock.calls.length,
            initialState.concurrency,
        );

        expect(podcastDownload.getAutoCacheDownloadQueueState()).toEqual({
            active: initialState.concurrency,
            capacity: initialState.capacity,
            concurrency: initialState.concurrency,
            queued: initialState.capacity,
        });
        expect(
            podcastDownload.downloadInBackground(
                "episode-overflow",
                "https://example.com/episode-overflow.mp3",
                "user-1",
            ),
        ).toBe(false);
        expect(mocks.logger.warn).toHaveBeenCalledWith(
            "Podcast auto-cache queue at capacity",
            {
                active: initialState.concurrency,
                capacity: initialState.capacity,
                queued: initialState.capacity,
            },
        );

        controls.releaseDownloads();
        await podcastDownload.drainAutoCacheDownloadQueue();
    });

    it("downloads every episode in a normal small auto-cache feed", async () => {
        const mocks = setupPodcastDownloadMocks();
        const controls = mockControlledSuccessfulDownloads(mocks);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        controls.releaseDownloads();

        for (let index = 0; index < 2; index += 1) {
            expect(
                podcastDownload.downloadInBackground(
                    `episode-small-feed-${index}`,
                    `https://example.com/episode-small-feed-${index}.mp3`,
                    "user-1",
                ),
            ).toBe(true);
        }
        await podcastDownload.drainAutoCacheDownloadQueue();

        expect(controls.getCompleted()).toBe(2);
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(2);
        expect(podcastDownload.getAutoCacheDownloadQueueState()).toEqual(
            expect.objectContaining({ active: 0, queued: 0 }),
        );
    });

    it("clamps runtime progress to 100% while still downloading", async () => {
        const { body } = streamFixture();
        const downloads = await startTransfer();
        await waitForCount(() => Number(body.readableFlowing === true), 1);
        body.write(Buffer.alloc(6));
        expect(downloads.getDownloadProgress("episode-stream")).toEqual({
            progress: 100,
            downloading: true,
        });
        body.end();
        await downloads.drainAutoCacheDownloadQueue();
        expect(downloads.getDownloadProgress("episode-stream")).toBeNull();
    });

    it("shows in-progress state while total bytes are unknown", async () => {
        const { mocks, body } = streamFixture("0");
        mocks.prisma.podcastEpisode.findUnique.mockResolvedValue({
            fileSize: 0,
            podcastId: "podcast-1",
        });
        const downloads = await startTransfer();
        await waitForCount(() => Number(body.readableFlowing === true), 1);
        body.write("abc");
        expect(downloads.getDownloadProgress("episode-stream")).toEqual({
            progress: 0,
            downloading: true,
        });
        body.end();
        await downloads.drainAutoCacheDownloadQueue();
        expect(downloads.getDownloadProgress("episode-stream")).toBeNull();
    });
});

describe("podcast download persistence and retries", () => {
    it("retries transient Prisma failures while validating cache metadata", async () => {
        const mocks = setupPodcastDownloadMocks();
        const setTimeoutSpy = mockImmediateTimers();
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock)
            .mockRejectedValueOnce(
                new Error("Response from the Engine was empty"),
            )
            .mockResolvedValueOnce({ fileSize: 1_048_576 });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cachedPath =
            await podcastDownload.getCachedFilePath("episode-retry");

        expect(cachedPath).toBe(
            "/music/.soundspan/podcast-audio/episode-retry.mp3",
        );
        expect(mocks.prisma.$connect).toHaveBeenCalledTimes(1);
        expect(mocks.logger.warn).toHaveBeenCalled();
        expect(mocks.prisma.podcastEpisode.findUnique).toHaveBeenCalledTimes(2);
        setTimeoutSpy.mockRestore();
    });

    it("retries rust panic and unknown Prisma errors before succeeding", async () => {
        const mocks = setupPodcastDownloadMocks();
        const setTimeoutSpy = mockImmediateTimers();
        const rustPanic = new (mocks.Prisma as any).PrismaClientRustPanicError(
            "panic",
        );
        const unknownTransient = new (
            mocks.Prisma as any
        ).PrismaClientUnknownRequestError("Engine has already exited");
        (mocks.prisma.podcastDownload.findMany as jest.Mock)
            .mockRejectedValueOnce(rustPanic)
            .mockRejectedValueOnce(unknownTransient)
            .mockResolvedValueOnce([]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        await expect(podcastDownload.getCacheStats()).resolves.toEqual({
            totalFiles: 0,
            totalSizeMb: 0,
            oldestFile: null,
        });

        expect(mocks.prisma.$connect).toHaveBeenCalledTimes(2);
        setTimeoutSpy.mockRestore();
    });

    it("does not retry non-retryable known Prisma errors", async () => {
        const mocks = setupPodcastDownloadMocks();
        const nonRetryable = new (
            mocks.Prisma as any
        ).PrismaClientKnownRequestError("constraint violation");
        nonRetryable.code = "P2002";
        (
            mocks.prisma.podcastDownload.findMany as jest.Mock
        ).mockRejectedValueOnce(nonRetryable);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");

        await expect(podcastDownload.getCacheStats()).rejects.toBe(
            nonRetryable,
        );
        expect(mocks.prisma.$connect).not.toHaveBeenCalled();
    });

    it("completes a background download and upserts podcast cache metadata", async () => {
        const mocks = setupPodcastDownloadMocks();
        const setTimeoutSpy = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        (mocks.prisma.podcastDownload.upsert as jest.Mock)
            .mockRejectedValueOnce(new Error("Connection reset"))
            .mockResolvedValueOnce(undefined);

        mocks.axiosGet.mockResolvedValueOnce(
            createSuccessfulDownloadResponse(),
        );
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");

        podcastDownload.downloadInBackground(
            "episode-complete",
            "https://example.com/episode-complete.mp3",
            "user-1",
        );
        await podcastDownload.drainAutoCacheDownloadQueue();

        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    userId_episodeId: {
                        userId: "user-1",
                        episodeId: "episode-complete",
                    },
                },
            }),
        );
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(2);
        expect(mocks.prisma.$connect).toHaveBeenCalledTimes(1);
        expect(mocks.fsPromises.rename).toHaveBeenCalledWith(
            "/music/.soundspan/podcast-audio/episode-complete.tmp",
            "/music/.soundspan/podcast-audio/episode-complete.mp3",
        );
        expect(podcastDownload.isDownloading("episode-complete")).toBe(false);
        setTimeoutSpy.mockRestore();
    });

    it("deletes cache and db record when canonical episode size mismatches local cache", async () => {
        const mocks = setupPodcastDownloadMocks();
        (mocks.fsPromises.stat as jest.Mock).mockResolvedValue({
            size: 512 * 1024,
        });
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue(
            {
                fileSize: 2 * 1024 * 1024,
            },
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cachedPath = await podcastDownload.getCachedFilePath(
            "episode-size-mismatch",
        );

        expect(cachedPath).toBeNull();
        expect(mocks.fsPromises.unlink).toHaveBeenCalledWith(
            "/music/.soundspan/podcast-audio/episode-size-mismatch.mp3",
        );
        expect(mocks.prisma.podcastDownload.deleteMany).toHaveBeenCalledWith({
            where: { episodeId: "episode-size-mismatch" },
        });
    });

    it("does not touch stale cache files when the ownership record is missing", async () => {
        const mocks = setupPodcastDownloadMocks();
        (mocks.fsPromises.stat as jest.Mock).mockResolvedValue({
            size: 1_000_000,
        });
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue(
            {
                fileSize: 0,
            },
        );
        (mocks.prisma.podcastDownload.findFirst as jest.Mock).mockResolvedValue(
            null,
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cachedPath =
            await podcastDownload.getCachedFilePath("episode-missing-db");

        expect(cachedPath).toBeNull();
        expect(mocks.fsPromises.unlink).not.toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.deleteMany).not.toHaveBeenCalled();
    });

    it("rejects declared media sizes above the download limit before opening a file", async () => {
        const { mocks, body } = streamFixture(String(1024 * 1024 * 1024 + 1));
        const downloads = await startTransfer();
        await downloads.drainAutoCacheDownloadQueue();
        expect(body.destroyed).toBe(true);
        expect(mocks.fsModule.createWriteStream).not.toHaveBeenCalled();
        expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
    });

    it("aborts and cleans up when observed media bytes exceed the download limit", async () => {
        const { mocks, body, writer } = streamFixture("0");
        mocks.prisma.podcastEpisode.findUnique.mockResolvedValue({
            fileSize: 0,
            podcastId: "podcast-1",
        });
        const downloads = await startTransfer();
        await waitForCount(() => Number(body.readableFlowing === true), 1);
        // Reuse a single chunk to exercise the real stream without a GiB allocation.
        const chunk = Buffer.alloc(8 * 1024 * 1024);
        for (let index = 0; index < 128; index += 1) body.write(chunk);
        body.end("x");
        await downloads.drainAutoCacheDownloadQueue();
        expect(body.destroyed).toBe(true);
        expect(writer.destroyed).toBe(true);
        expect(mocks.axiosGet).toHaveBeenCalledTimes(1);
        expect(mocks.fsPromises.unlink).toHaveBeenCalledWith(
            "/music/.soundspan/podcast-audio/episode-stream.tmp",
        );
        expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
        expect(mocks.logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "size" },
        );
    });

    it("deletes cache and db record when db-recorded file size mismatches", async () => {
        const mocks = setupPodcastDownloadMocks();
        (mocks.prisma.podcastEpisode.findUnique as jest.Mock).mockResolvedValue(
            {
                fileSize: 0,
            },
        );
        (mocks.fsPromises.stat as jest.Mock).mockResolvedValue({
            size: 1_000_000,
        });
        (mocks.prisma.podcastDownload.findFirst as jest.Mock).mockResolvedValue(
            {
                id: "dl-1",
                fileSizeMb: 2,
            },
        );

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cachedPath = await podcastDownload.getCachedFilePath(
            "episode-db-mismatch",
        );

        expect(cachedPath).toBeNull();
        expect(mocks.prisma.podcastDownload.deleteMany).toHaveBeenCalledWith({
            where: { episodeId: "episode-db-mismatch" },
        });
    });

    it.each([0, 30])(
        "corrects a missing or inaccurate size (%i) from Content-Length",
        async (fileSize) => {
            const { mocks, body } = streamFixture();
            mocks.prisma.podcastEpisode.findUnique.mockResolvedValue({
                fileSize,
                podcastId: "podcast-1",
            });
            const downloads = await startTransfer();
            body.end("abc");
            await downloads.drainAutoCacheDownloadQueue();
            expect(mocks.prisma.podcastEpisode.update).toHaveBeenCalledWith({
                where: { id: "episode-stream" },
                data: { fileSize: 3 },
            });
        },
    );

    it("falls back to database file size when content-length is missing", async () => {
        const { mocks, body } = streamFixture("0");
        const downloads = await startTransfer();
        body.end("abc");
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.prisma.podcastEpisode.findUnique).toHaveBeenCalledWith({
            where: { id: "episode-stream" },
            select: { fileSize: true, podcastId: true },
        });
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalled();
        expect(mocks.prisma.podcastEpisode.update).not.toHaveBeenCalled();
    });

    it("retries failed downloads and succeeds on a later attempt", async () => {
        const mocks = setupPodcastDownloadMocks();
        const timers = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        mocks.axiosGet
            .mockRejectedValueOnce(new Error("network flake"))
            .mockResolvedValueOnce(createSuccessfulDownloadResponse());
        try {
            await expectSuccessfulRetry(mocks, await startTransfer());
        } finally {
            timers.mockRestore();
        }
    });

    it("aborts stalled download streams after the idle timeout", async () => {
        jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
        const mocks = setupPodcastDownloadMocks();
        mockUncachedThreeByteEpisodes(mocks);
        const streams = Array.from({ length: 3 }, () => new PassThrough());
        for (const body of streams)
            mocks.axiosGet.mockResolvedValueOnce(mediaResponse(body));
        const downloads = await startTransfer();
        for (let attempt = 0; attempt < 3; attempt += 1) {
            await waitForCount(
                () => Number(streams[attempt].readableFlowing === true),
                1,
            );
            expect(mocks.axiosGet).toHaveBeenCalledTimes(attempt + 1);
            await jest.advanceTimersByTimeAsync(120_000);
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (attempt < 2) await jest.advanceTimersByTimeAsync(5_000);
        }
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.axiosGet).toHaveBeenCalledTimes(3);
        for (const [, options] of (mocks.axiosGet as jest.Mock).mock.calls) {
            expect(options.signal.aborted).toBe(true);
        }
        expect(streams.every((body) => body.destroyed)).toBe(true);
        expect(mocks.fsModule.createWriteStream).toHaveBeenCalledTimes(3);
        for (const { value } of mocks.fsModule.createWriteStream.mock.results)
            expect(value.destroyed).toBe(true);
        expect(downloads.isDownloading("episode-stream")).toBe(false);
        expect(downloads.getDownloadProgress("episode-stream")).toBeNull();
        expect(mocks.fsPromises.unlink).toHaveBeenCalledWith(
            "/music/.soundspan/podcast-audio/episode-stream.tmp",
        );
        expect(mocks.logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "idle-timeout" },
        );
    });

    it("resets the download idle timeout when data arrives", async () => {
        jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
        const { mocks, body, writer } = streamFixture();
        const downloads = await startTransfer();
        await waitForCount(() => Number(body.readableFlowing === true), 1);
        await jest.advanceTimersByTimeAsync(119_999);
        body.write("abc");
        await jest.advanceTimersByTimeAsync(119_999);
        const requestOptions = (mocks.axiosGet as jest.Mock).mock.calls[0][1];
        expect(requestOptions.signal.aborted).toBe(false);
        expect(body.destroyed).toBe(false);
        expect(writer.destroyed).toBe(false);
        body.end();
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalledTimes(1);
        expect(downloads.isDownloading("episode-stream")).toBe(false);
        expect(jest.getTimerCount()).toBe(0);
    });

    it("retries an incomplete download before succeeding", async () => {
        const { mocks, body, writer } = streamFixture();
        const timers = mockImmediateTimers();
        mocks.fsPromises.stat.mockResolvedValueOnce({ size: 2 });
        try {
            const downloads = await startTransfer();
            body.end("ab");
            await expectSuccessfulRetry(mocks, downloads);
            expect(mocks.fsPromises.unlink).toHaveBeenCalledWith(
                "/music/.soundspan/podcast-audio/episode-stream.tmp",
            );
            expect(writer.writableFinished).toBe(true);
        } finally {
            timers.mockRestore();
        }
    });

    it("gives up after download retry exhaustion", async () => {
        const mocks = setupPodcastDownloadMocks();
        const timers = mockImmediateTimers();
        mockUncachedThreeByteEpisodes(mocks);
        const streams = Array.from({ length: 3 }, () => new PassThrough());
        for (const body of streams)
            mocks.axiosGet.mockResolvedValueOnce(mediaResponse(body));
        try {
            const downloads = await startTransfer();
            for (const body of streams) {
                await waitForCount(
                    () => Number(body.readableFlowing === true),
                    1,
                );
                body.destroy(new Error("private-fixture-stream"));
            }
            await downloads.drainAutoCacheDownloadQueue();
            expect(mocks.axiosGet).toHaveBeenCalledTimes(3);
            expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
            expect(downloads.getDownloadProgress("episode-stream")).toBeNull();
            expect(downloads.isDownloading("episode-stream")).toBe(false);
            expect(mocks.logger.error).toHaveBeenCalledWith(
                "Background download failed",
                { reason: "transfer" },
            );
            expect(privateInputsLogged(mocks)).toBe(false);
        } finally {
            timers.mockRestore();
        }
    });
});

describe("podcast download redirects and cleanup", () => {
    it("blocks private audio URLs without fetching or writing a final file", async () => {
        const mocks = setupPodcastDownloadMocks();
        mocks.fsPromises.access.mockRejectedValue(new Error("not found"));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        podcastDownload.downloadInBackground(
            "episode-private",
            "http://169.254.169.254/latest.mp3",
            "user-1",
        );
        for (let i = 0; i < 5; i += 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(mocks.axiosGet).not.toHaveBeenCalled();
        expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.upsert).not.toHaveBeenCalled();
        expect(mocks.logger.error).toHaveBeenCalledWith(
            "Background download failed",
            { reason: "blocked" },
        );
    });

    it("blocks a private redirect without fetching the private host", async () => {
        const mocks = setupPodcastDownloadMocks();
        const privateUrl = "http://10.0.0.5/x.mp3";
        const interimStream = { destroy: jest.fn() };
        mocks.fsPromises.access.mockRejectedValue(new Error("not found"));
        (mocks.axiosGet as jest.Mock).mockResolvedValueOnce({
            status: 302,
            headers: { location: privateUrl },
            data: interimStream,
        });

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        podcastDownload.downloadInBackground(
            "episode-private-redirect",
            "https://audio.example/episode.mp3",
            "user-1",
        );
        for (let i = 0; i < 5; i += 1) {
            await new Promise<void>((resolve) => setImmediate(resolve));
        }

        expect(mocks.axiosGet).toHaveBeenCalledTimes(1);
        expect(mocks.axiosGet).not.toHaveBeenCalledWith(
            privateUrl,
            expect.anything(),
        );
        expect(interimStream.destroy).toHaveBeenCalled();
        expect(mocks.fsPromises.rename).not.toHaveBeenCalled();
    });

    it("downloads across a public redirect chain", async () => {
        const mocks = setupPodcastDownloadMocks();
        const cdnUrl = "https://cdn.example/episode.mp3";
        const interimStream = { destroy: jest.fn() };
        mockUncachedThreeByteEpisodes(mocks);
        (mocks.axiosGet as jest.Mock)
            .mockResolvedValueOnce({
                status: 302,
                headers: { location: cdnUrl },
                data: interimStream,
            })
            .mockResolvedValueOnce(createSuccessfulDownloadResponse());
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        podcastDownload.downloadInBackground(
            "episode-public-redirect",
            "https://audio.example/episode.mp3",
            "user-1",
        );
        await podcastDownload.drainAutoCacheDownloadQueue();
        expect(mocks.axiosGet).toHaveBeenNthCalledWith(
            2,
            cdnUrl,
            expect.objectContaining({
                maxRedirects: 0,
                timeout: 600_000,
                decompress: false,
                headers: {
                    "User-Agent": expect.any(String),
                    "Accept-Encoding": "identity",
                },
            }),
        );
        expect(interimStream.destroy).toHaveBeenCalled();
        expect(mocks.fsPromises.rename).toHaveBeenCalled();
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalled();
    });

    it("warns and continues when Content-Length persistence fails", async () => {
        const { mocks, body } = streamFixture();
        mocks.prisma.podcastEpisode.findUnique.mockResolvedValue({
            fileSize: 0,
            podcastId: "podcast-1",
        });
        mocks.prisma.podcastEpisode.update.mockRejectedValue(
            new Error("fileSize update failed"),
        );
        const downloads = await startTransfer();
        body.end("abc");
        await downloads.drainAutoCacheDownloadQueue();
        expect(mocks.logger.warn).toHaveBeenCalledWith(
            "Failed to persist the podcast download size",
        );
        expect(mocks.prisma.podcastDownload.upsert).toHaveBeenCalled();
    });

    it("logs cleanup errors and continues processing remaining expired entries", async () => {
        const mocks = setupPodcastDownloadMocks();
        (
            mocks.prisma.podcastDownload.findMany as jest.Mock
        ).mockResolvedValueOnce([
            {
                id: "d-fail",
                localPath: "/music/.soundspan/podcast-audio/fail.mp3",
                fileSizeMb: 3,
                lastAccessedAt: new Date("2024-01-01T00:00:00.000Z"),
            },
        ]);
        (
            mocks.prisma.podcastDownload.delete as jest.Mock
        ).mockRejectedValueOnce(new Error("db delete failed"));

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cleanup = await podcastDownload.cleanupExpiredCache();

        expect(cleanup).toEqual({ deleted: 0, freedMb: 0 });
        expect(mocks.logger.error).toHaveBeenCalledWith(
            "Failed to delete an expired podcast download",
        );
    });

    it("never unlinks cleanup records outside the podcast cache", async () => {
        const mocks = setupPodcastDownloadMocks();
        (
            mocks.prisma.podcastDownload.findMany as jest.Mock
        ).mockResolvedValueOnce([
            {
                id: "d-outside",
                localPath: "/tmp/victim.mp3",
                fileSizeMb: 3,
                lastAccessedAt: new Date("2024-01-01T00:00:00.000Z"),
            },
        ]);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const podcastDownload = require("../podcastDownload");
        const cleanup = await podcastDownload.cleanupExpiredCache();

        expect(mocks.fsPromises.unlink).not.toHaveBeenCalledWith(
            "/tmp/victim.mp3",
        );
        expect(mocks.prisma.podcastDownload.delete).toHaveBeenCalledWith({
            where: { id: "d-outside" },
        });
        expect(cleanup).toEqual({ deleted: 1, freedMb: 0 });
    });
});
