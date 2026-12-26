import { Request, Response } from "express";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { inspect } from "node:util";

const mockLookup = jest.fn();
jest.mock("dns/promises", () => ({
    lookup: (...args: unknown[]) => mockLookup(...args),
}));

jest.mock("../../middleware/auth", () => ({
    requireAuth: (_req: Request, _res: Response, next: () => void) => next(),
    requireAuthOrToken: (_req: Request, _res: Response, next: () => void) =>
        next(),
}));

const mockStreamLog = jest.fn();
jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(() => ({
            debug: mockStreamLog,
            info: mockStreamLog,
            warn: mockStreamLog,
            error: mockStreamLog,
        })),
    },
}));

function runTransaction(
    batch: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>),
): Promise<unknown> {
    return Array.isArray(batch) ? Promise.all(batch) : batch(prisma);
}

const prisma = {
    $connect: jest.fn(),
    $transaction: jest.fn(runTransaction),
    podcast: {
        findUnique: jest.fn(),
    },
    podcastEpisode: {
        findUnique: jest.fn(),
        update: jest.fn(),
    },
    podcastProgress: {
        upsert: jest.fn(),
        deleteMany: jest.fn(),
    },
    podcastRecommendation: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
        createMany: jest.fn(),
    },
    track: {
        count: jest.fn(),
    },
    downloadJob: {
        findMany: jest.fn(),
        updateMany: jest.fn(),
    },
    album: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
    },
    artist: {
        findUnique: jest.fn(),
    },
};

jest.mock("../../utils/db", () => ({
    prisma,
    Prisma: {
        PrismaClientKnownRequestError: class PrismaClientKnownRequestError extends Error {
            code = "P2037";
        },
        PrismaClientRustPanicError: class PrismaClientRustPanicError extends Error {},
        PrismaClientUnknownRequestError: class PrismaClientUnknownRequestError extends Error {},
    },
}));

jest.mock("../../services/rssParser", () => ({
    rssParserService: {
        parseFeed: jest.fn(async () => ({
            podcast: {
                title: "Mock Podcast",
                author: "Host",
                description: "Desc",
                imageUrl: "https://image/pod.jpg",
                language: "en",
                explicit: false,
            },
            episodes: [],
        })),
    },
}));

jest.mock("../../services/podcastCache", () => ({
    podcastCacheService: {
        syncAllCovers: jest.fn(async () => ({ synced: 0 })),
        syncEpisodeCovers: jest.fn(async () => ({ synced: 0 })),
        getCoverCacheRoot: () => "/cache",
    },
}));

const getCachedFilePath = jest.fn();
const isDownloading = jest.fn();
const getDownloadProgress = jest.fn();
const downloadInBackground = jest.fn();
jest.mock("../../services/podcastDownload", () => ({
    getCachedFilePath: (episodeId: string) => getCachedFilePath(episodeId),
    isDownloading: (episodeId: string) => isDownloading(episodeId),
    getDownloadProgress: (episodeId: string) => getDownloadProgress(episodeId),
    downloadInBackground: (
        episodeId: string,
        audioUrl: string,
        userId: string,
    ) => downloadInBackground(episodeId, audioUrl, userId),
}));

const getSimilarPodcasts = jest.fn();
jest.mock("../../services/itunes", () => ({
    itunesService: {
        getSimilarPodcasts: (
            title: string,
            description?: string,
            author?: string,
        ) => getSimilarPodcasts(title, description, author),
    },
}));

jest.mock("../../services/discoverWeekly", () => ({
    discoverWeeklyService: {
        checkBatchCompletion: jest.fn(async () => undefined),
        buildFinalPlaylist: jest.fn(async () => undefined),
        reconcileDiscoveryTracks: jest.fn(async () => ({
            tracksAdded: 0,
            batchesChecked: 0,
        })),
    },
}));

jest.mock("../../services/spotifyImport", () => ({
    spotifyImportService: {
        reconcilePendingTracks: jest.fn(async () => ({
            tracksAdded: 0,
            playlistsUpdated: 0,
        })),
        buildPlaylistAfterScan: jest.fn(async () => undefined),
    },
}));

jest.mock("../../services/notificationService", () => ({
    notificationService: {
        notifySystem: jest.fn(async () => undefined),
    },
}));

jest.mock("../../workers/unifiedEnrichment", () => ({
    triggerEnrichmentNow: jest.fn(async () => ({ tracks: 0 })),
}));

jest.mock("../../workers/artistEnrichment", () => ({
    enrichSimilarArtist: jest.fn(async () => undefined),
}));

const mockParseRangeHeader = jest.fn();
jest.mock("../../utils/rangeParser", () => ({
    parseRangeHeader: (...args: any[]) => mockParseRangeHeader(...args),
}));

const mockAxiosGet = jest.fn();
const mockAxiosHead = jest.fn();
const mockAxiosIsCancel = jest.fn();
const mockAxiosIsAxiosError = jest.fn();
jest.mock("axios", () => ({
    __esModule: true,
    default: {
        get: (...args: any[]) => mockAxiosGet(...args),
        head: (...args: any[]) => mockAxiosHead(...args),
        isCancel: (error: any) => mockAxiosIsCancel(error),
        isAxiosError: (error: any) => mockAxiosIsAxiosError(error),
    },
}));

const mockFsStat = jest.fn();
const mockCreateReadStream = jest.fn();
jest.mock("fs", () => ({
    __esModule: true,
    default: {
        promises: {
            stat: (...args: any[]) => mockFsStat(...args),
        },
        createReadStream: (...args: any[]) => mockCreateReadStream(...args),
    },
    promises: {
        stat: (...args: any[]) => mockFsStat(...args),
    },
    createReadStream: (...args: any[]) => mockCreateReadStream(...args),
}));

jest.mock("../../config", () => ({
    config: {
        get podcastDebug() {
            return process.env.PODCAST_DEBUG === "1";
        },
    },
}));

import router from "../podcasts";
import { logger } from "../../utils/logger";

function getHandler(
    path: string,
    method: "get" | "post" | "delete" | "options",
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer)
        throw new Error(`${method.toUpperCase()} route not found: ${path}`);
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

class EpisodeResponse extends EventEmitter {
    statusCode = 200;
    body: unknown;
    headers: Record<string, unknown> = {};
    headersSent = false;
    writableEnded = false;
    sentFile?: string;
    sentFileOptions?: unknown;
    redirectedTo?: string;
    status = jest.fn((code: number) => {
        this.statusCode = code;
        return this;
    });
    json = jest.fn((payload: unknown) => {
        this.body = payload;
        this.headersSent = true;
        return this;
    });
    setHeader = jest.fn((key: string, value: unknown) => {
        this.headers[key] = value;
        return this;
    });
    set = jest.fn((headers: Record<string, unknown>) => {
        Object.assign(this.headers, headers);
        return this;
    });
    writeHead = jest.fn((code: number, headers?: Record<string, unknown>) => {
        this.statusCode = code;
        Object.assign(this.headers, headers);
        return this;
    });
    sendFile = jest.fn((filePath: string, options: unknown) => {
        this.sentFile = filePath;
        this.sentFileOptions = options;
        this.headersSent = true;
        return this;
    });
    redirect = jest.fn((url: string) => {
        this.redirectedTo = url;
        this.headersSent = true;
        return this;
    });
    end = jest.fn(() => {
        this.writableEnded = true;
        this.headersSent = true;
        return this;
    });
}

function createRes() {
    return new EpisodeResponse();
}

function createStream() {
    const stream: any = {
        destroyed: false,
        on: jest.fn(),
        pipe: jest.fn(),
        destroy: jest.fn(function () {
            stream.destroyed = true;
        }),
    };
    stream.on.mockImplementation(() => stream);
    return stream;
}

const cacheStatusHandler = getHandler(
    "/:podcastId/episodes/:episodeId/cache-status",
    "get",
);
const streamHandler = getHandler(
    "/:podcastId/episodes/:episodeId/stream",
    "get",
);
const progressHandler = getHandler(
    "/:podcastId/episodes/:episodeId/progress",
    "post",
);
const clearProgressHandler = getHandler(
    "/:podcastId/episodes/:episodeId/progress",
    "delete",
);
const similarHandler = getHandler("/:id/similar", "get");
const podcastCoverOptionsHandler = getHandler("/:id/cover", "options");
const coverHandler = getHandler("/:id/cover", "get");
const episodeCoverOptionsHandler = getHandler(
    "/episodes/:episodeId/cover",
    "options",
);
const episodeCoverHandler = getHandler("/episodes/:episodeId/cover", "get");

beforeEach(() => {
    jest.clearAllMocks();

    resetPodcastQueries();
    resetPodcastMedia();
});

function resetPodcastQueries() {
    prisma.$transaction.mockReset().mockImplementation(runTransaction);
    prisma.$connect.mockResolvedValue(undefined);
    prisma.podcast.findUnique.mockResolvedValue(null);
    prisma.podcastEpisode.findUnique.mockReset().mockResolvedValue(null);
    prisma.podcastEpisode.update.mockResolvedValue({});
    prisma.podcastProgress.upsert.mockReset().mockResolvedValue({
        currentTime: 30,
        duration: 60,
        isFinished: false,
    });
    prisma.podcastProgress.deleteMany.mockResolvedValue({ count: 1 });
    prisma.podcastRecommendation.findMany.mockResolvedValue([]);
    prisma.podcastRecommendation.deleteMany.mockResolvedValue({ count: 0 });
    prisma.podcastRecommendation.createMany.mockResolvedValue({ count: 0 });
    prisma.track.count.mockResolvedValue(0);
    prisma.downloadJob.findMany.mockResolvedValue([]);
    prisma.downloadJob.updateMany.mockResolvedValue({ count: 0 });
    prisma.album.findMany.mockResolvedValue([]);
    prisma.album.findFirst.mockResolvedValue(null);
    prisma.artist.findUnique.mockResolvedValue(null);
}

function resetPodcastMedia() {
    getCachedFilePath.mockResolvedValue(null);
    isDownloading.mockReturnValue(false);
    getDownloadProgress.mockReturnValue(null);
    downloadInBackground.mockImplementation(() => undefined);

    getSimilarPodcasts.mockResolvedValue([]);

    mockParseRangeHeader.mockReturnValue({ ok: true, start: 0, end: 99 });
    mockLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    mockAxiosGet.mockReset();
    mockAxiosHead.mockReset();
    mockAxiosIsCancel.mockReturnValue(false);
    mockAxiosIsAxiosError.mockReturnValue(false);
    mockFsStat.mockResolvedValue({ size: 1000 });
    mockCreateReadStream.mockReset();
}

describe("episode subscription and stream lifetime", () => {
    const episode = {
        id: "ep",
        title: "private-title",
        guid: "private-guid",
        audioUrl: "https://media.example/episode.mp3?key=private-address",
        mimeType: "audio/mpeg",
        fileSize: 100,
    };
    const req = {
        params: { podcastId: "show", episodeId: "ep" },
        user: { id: "listener" },
        headers: { "user-agent": "private-agent" },
    };
    const media = (body: ReturnType<typeof createStream>) => ({
        status: 200,
        headers: { "content-length": "100" },
        data: body,
    });

    it.each([cacheStatusHandler, streamHandler])(
        "rejects a missing listener before reading media",
        async (handler) => {
            const res = createRes();
            await handler({ ...req, user: undefined }, res);
            expect(res.statusCode).toBe(404);
            expect(prisma.podcastEpisode.findUnique).not.toHaveBeenCalled();
            expect(getCachedFilePath).not.toHaveBeenCalled();
        },
    );

    it("does not send private playback data to shared caches or logs", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet.mockResolvedValueOnce(media(createStream()));
        await streamHandler(req, res);
        expect(res.statusCode).toBe(200);
        expect(res.headers["Cache-Control"]).toBe("private, no-store");
        expect(
            inspect(mockStreamLog.mock.calls, { depth: null }).includes(
                "private-",
            ),
        ).toBe(false);
        expect(
            inspect(jest.mocked(logger.debug).mock.calls, {
                depth: null,
            }).includes("private-"),
        ).toBe(false);
    });

    it("avoids leaking cache paths and failure text through diagnostic mode", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        getCachedFilePath.mockResolvedValueOnce(
            "/private-directory/episode.mp3",
        );
        mockFsStat.mockRejectedValueOnce(new Error("private-read-error"));
        mockAxiosGet.mockRejectedValueOnce(
            Object.assign(
                new Error(
                    "private-provider https://example.org/?key=private-address",
                ),
                { code: "ENOTFOUND" },
            ),
        );
        await streamHandler(req, res);
        expect(res.statusCode).toBe(500);
        const calls = [
            mockStreamLog,
            logger.error,
            logger.debug,
            logger.warn,
        ].flatMap((fn) => (jest.isMockFunction(fn) ? fn.mock.calls : []));
        expect(inspect(calls, { depth: null }).includes("private-")).toBe(
            false,
        );
        expect(mockStreamLog).toHaveBeenCalledWith("Episode stream failed", {
            ...req.params,
            error: expect.objectContaining({ message: "ENOTFOUND" }),
        });
    });

    it("discards work after the browser closes during media lookup", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockImplementationOnce(async () => {
            res.emit("close");
            return episode;
        });
        await streamHandler(req, res);
        expect(getCachedFilePath).not.toHaveBeenCalled();
        expect(downloadInBackground).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
        expect(res.writeHead).not.toHaveBeenCalled();
    });

    it("stops after a late size response on a closed browser connection", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            ...episode,
            fileSize: null,
        });
        mockAxiosHead.mockImplementationOnce(async () => {
            res.emit("close");
            return { headers: { "content-length": "100" } };
        });
        await streamHandler(req, res);
        expect(mockAxiosHead.mock.calls[0][1].signal?.aborted).toBe(true);
        expect(prisma.podcastEpisode.update).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("closes a late response without forwarding it", async () => {
        const res = createRes();
        const body = createStream();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet.mockImplementationOnce(async () => {
            res.emit("close");
            return media(body);
        });
        await streamHandler(req, res);
        expect(body.destroy).toHaveBeenCalledTimes(1);
        expect(body.pipe).not.toHaveBeenCalled();
        expect(res.writeHead).not.toHaveBeenCalled();
    });

    it.each(["bytes=110-", "bytes=110-112", "BYTES=110-", "bytes=-3"])(
        "streams %s beyond the enclosure size",
        async (range) => {
            const res = createRes();
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
            mockParseRangeHeader.mockImplementation(
                jest.requireActual("../../utils/rangeParser").parseRangeHeader,
            );
            const data = Readable.from([Buffer.from("abc")]);
            const write = jest.fn(() => true);
            Object.assign(res, { write });
            mockAxiosGet.mockResolvedValueOnce({
                status: 206,
                headers: {
                    "content-range": "Bytes 110-112/113",
                    "content-length": "3",
                },
                data,
            });
            await streamHandler({ ...req, headers: { range } }, res);
            expect(res.statusCode).toBe(206);
            expect(mockAxiosGet.mock.calls[0][1].headers.Range).toBe(
                range.toLowerCase(),
            );
            expect(res.headers["Content-Range"]).toBe("bytes 110-112/113");
            expect(res.headers["Content-Length"]).toBe(3);
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(write).toHaveBeenCalledWith(Buffer.from("abc"));
            expect(res.end).toHaveBeenCalled();
        },
    );

    it("accepts Bytes=0-99 like bytes=0-99", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockParseRangeHeader.mockImplementation(
            jest.requireActual("../../utils/rangeParser").parseRangeHeader,
        );
        mockAxiosGet.mockResolvedValueOnce({
            ...media(createStream()),
            status: 206,
        });
        await streamHandler({ ...req, headers: { range: "Bytes=0-99" } }, res);
        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe("bytes 0-99/100");
    });

    it("normalizes the suffix range before forwarding it upstream", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet.mockResolvedValueOnce(media(createStream()));
        const range = "BYTES=-0005";
        await streamHandler({ ...req, headers: { range } }, res);
        expect(mockAxiosGet.mock.calls[0][1].headers.Range).toBe("bytes=-5");
    });

    it.each([200, 206])(
        "serves full audio when a suffix receives %i without Content-Range",
        async (status) => {
            const res = createRes();
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
            const first = createStream();
            mockAxiosGet.mockResolvedValueOnce({ ...media(first), status });
            if (status === 206)
                mockAxiosGet.mockResolvedValueOnce(media(createStream()));
            await streamHandler(
                { ...req, headers: { range: "Bytes=-3" } },
                res,
            );
            expect(mockAxiosGet.mock.calls[0][1].headers.Range).toBe(
                "bytes=-3",
            );
            expect(mockAxiosGet).toHaveBeenCalledTimes(status === 206 ? 2 : 1);
            expect(res.statusCode).toBe(200);
            expect(res.headers["Content-Range"]).toBeUndefined();
        },
    );

    it("relays upstream 416 at the stored length without retrying", async () => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockParseRangeHeader.mockReturnValueOnce({ ok: false });
        const data = createStream();
        mockAxiosGet.mockRejectedValueOnce({
            response: {
                status: 416,
                headers: { "content-range": "bytes */98" },
                data,
            },
        });
        await streamHandler({ ...req, headers: { range: "bytes=100-" } }, res);
        expect(res.statusCode).toBe(416);
        expect(res.headers["Content-Range"]).toBe("bytes */98");
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(data.destroy).toHaveBeenCalled();
    });

    it("streams the cached tail window for a seek beyond EOF", async () => {
        const res = createRes();
        const file = Buffer.alloc(1024 * 1024 + 10, 1);
        file.fill(0, 0, 10);
        const chunks: Buffer[] = [];
        Object.assign(res, { write: (chunk: Buffer) => chunks.push(chunk) });
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        getCachedFilePath.mockResolvedValueOnce("/cache/ep.mp3");
        mockFsStat.mockResolvedValueOnce({ size: file.length });
        mockParseRangeHeader.mockReturnValueOnce({ ok: false });
        mockCreateReadStream.mockImplementationOnce((_path, { start, end }) =>
            Readable.from([file.subarray(start, end + 1)]),
        );

        const range = `bytes=${file.length + 10}-`;
        await streamHandler({ ...req, headers: { range } }, res);

        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe(
            `bytes 10-${file.length - 1}/${file.length}`,
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(Buffer.concat(chunks).equals(file.subarray(10))).toBe(true);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("disposes a refused range response before retrying once", async () => {
        const res = createRes();
        const refused = createStream();
        const second = createStream();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet
            .mockRejectedValueOnce({
                response: { status: 416, data: refused },
            })
            .mockResolvedValueOnce(media(second));
        await streamHandler({ ...req, headers: { range: "bytes=0-99" } }, res);
        expect(refused.destroy).toHaveBeenCalledTimes(1);
        expect(second.pipe).toHaveBeenCalledWith(res);
        expect(res.headers["Cache-Control"]).toBe("private, no-store");
    });

    it.each([
        { "content-range": "bytes 38-37/90" },
        { "content-range": "bytes 38-98/100", "content-length": "62" },
        { "content-range": "bytes 37-98/100" },
        { "content-range": "bytes 38-99/99" },
        { "content-range": "bytes 38-99/100", "content-length": "63" },
        { "content-length": "62x" },
        { "content-length": "32" },
        { "content-range": "invalid" },
    ])(
        "falls back to full media before sending a contradictory 206 %j",
        async (headers) => {
            const res = createRes();
            const first = createStream();
            const second = createStream();
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
            mockParseRangeHeader.mockReturnValueOnce({
                ok: true,
                start: 38,
                end: 99,
            });
            mockAxiosGet
                .mockResolvedValueOnce({ data: first, status: 206, headers })
                .mockResolvedValueOnce(media(second));
            await streamHandler(
                { ...req, headers: { range: "bytes=38-99" } },
                res,
            );
            expect(first.destroy).toHaveBeenCalledTimes(1);
            expect(first.pipe).not.toHaveBeenCalled();
            expect(res.statusCode).toBe(200);
            expect(res.writeHead).toHaveBeenCalledTimes(1);
            expect(res.headers["Content-Range"]).toBeUndefined();
            expect(second.pipe).toHaveBeenCalledWith(res);
            expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        },
    );

    it.each([
        ["bytes 38-99/100", 62],
        ["Bytes 38-99/*", 62],
        ["Bytes 38-100/*", 63],
        ["bytes 38-89/90", 52],
        ["bytes 38-99/101", 62],
    ] as const)(
        "keeps a compatible partial response %s",
        async (range, length) => {
            const res = createRes();
            const first = createStream();
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
            mockParseRangeHeader.mockReturnValueOnce({
                ok: true,
                start: 38,
                end: 99,
            });
            mockAxiosGet.mockResolvedValueOnce({
                data: first,
                status: 206,
                headers: {
                    "content-range": range,
                    "content-length": String(length),
                },
            });
            await streamHandler(
                { ...req, headers: { range: "bytes=38-99" } },
                res,
            );
            expect(res.statusCode).toBe(206);
            expect(res.headers["Content-Range"]).toBe(
                range === "Bytes 38-99/*"
                    ? "bytes 38-99/100"
                    : range.toLowerCase(),
            );
            expect(res.headers["Content-Length"]).toBe(length);
            expect(first.pipe).toHaveBeenCalledWith(res);
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        },
    );

    it("releases the response when delivery finishes or closes prematurely", async () => {
        const body = createStream();
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet.mockResolvedValueOnce(media(body));
        await streamHandler(req, res);
        res.emit("finish");
        res.emit("close");
        expect(body.destroy).toHaveBeenCalledTimes(1);
        expect(res.listenerCount("finish")).toBe(0);
        expect(res.listenerCount("error")).toBe(0);
        expect(res.listenerCount("close")).toBe(0);
    });

    it("does not start another fetch after a response has been committed", async () => {
        const res = createRes();
        const body = createStream();
        body.pipe.mockImplementation(() => {
            res.headersSent = true;
            throw new Error("private-pipe");
        });
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(episode);
        mockAxiosGet.mockResolvedValueOnce(media(body));
        await streamHandler({ ...req, headers: { range: "bytes=0-99" } }, res);
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(body.destroy).toHaveBeenCalledTimes(1);
        expect(res.end).toHaveBeenCalledTimes(1);
    });

    it.each(["0", "-30", "34x", "33,22", "99999999999999999999"])(
        "ignores invalid lengths %s",
        async (length) => {
            const res = createRes();
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
                ...episode,
                fileSize: null,
            });
            mockAxiosHead.mockResolvedValueOnce({
                headers: { "content-length": length },
            });
            mockAxiosGet.mockResolvedValueOnce({
                ...media(createStream()),
                headers: { "content-length": length },
            });
            await streamHandler(req, res);
            expect(res.statusCode).toBe(200);
            expect(prisma.podcastEpisode.update).not.toHaveBeenCalled();
            expect(res.headers["Content-Length"]).toBeUndefined();
        },
    );

    it.each([
        "text/html",
        "text/html;audio/mpeg",
        "audio/invalid\r\n",
        "image/svg+xml",
    ])("serves only a known media type for %j", async (mimeType) => {
        const res = createRes();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            ...episode,
            mimeType,
        });
        mockAxiosGet.mockResolvedValueOnce(media(createStream()));
        await streamHandler(req, res);
        expect(res.headers["Content-Type"]).toBe("audio/mpeg");
        expect(res.headers["X-Content-Type-Options"]).toBe("nosniff");
    });
});

describe("cache reads and cached playback", () => {
    it("returns cache status data and handles cache-status failures", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValue({ id: "ep-1" });
        getCachedFilePath.mockResolvedValueOnce("/cache/episode.mp3");
        isDownloading.mockReturnValueOnce(true);
        getDownloadProgress.mockReturnValueOnce({ progress: 42 });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-1" },
            user: { id: "user-1" },
        } as any;
        const res = createRes();
        await cacheStatusHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            episodeId: "ep-1",
            cached: true,
            downloading: true,
            downloadProgress: 42,
            path: true,
        });

        getCachedFilePath.mockRejectedValueOnce(
            new Error("cache lookup failed"),
        );
        const errRes = createRes();
        await cacheStatusHandler(req, errRes);
        expect(errRes.statusCode).toBe(500);
        expect(errRes.body).toEqual({
            error: "Failed to check cache status",
        });
    });

    it("returns 404 for stream requests when episode does not exist", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce(null);

        const req = {
            params: { podcastId: "pod-1", episodeId: "missing" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Episode not found" });
    });

    it("streams cached episode ranges with proper 206 headers", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-1",
            title: "Episode One",
            guid: "guid-1",
            audioUrl: "https://audio/ep-1.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1000,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-1.mp3");
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 0,
            end: 99,
        });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-1" },
            user: { id: "user-1" },
            headers: { range: "bytes=0-99", origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockParseRangeHeader).toHaveBeenCalledWith("bytes=0-99", 1000);
        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe("bytes 0-99/1000");
        expect(mockCreateReadStream).toHaveBeenCalledWith("/cache/ep-1.mp3", {
            start: 0,
            end: 99,
        });
        expect(fileStream.pipe).toHaveBeenCalledWith(res);

        res.emit("close");
        expect(fileStream.destroy).toHaveBeenCalled();
    });

    it("clamps invalid cached range requests to a tail window", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-clamp",
            title: "Episode Clamp",
            guid: "guid-clamp",
            audioUrl: "https://audio/ep-clamp.mp3",
            mimeType: "audio/mpeg",
            fileSize: 2097152,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-clamp.mp3");
        mockFsStat.mockResolvedValueOnce({ size: 2097152 });
        mockParseRangeHeader.mockReturnValueOnce({ ok: false });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-clamp" },
            user: { id: "user-1" },
            headers: { range: "bytes=invalid", origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockCreateReadStream).toHaveBeenCalledWith(
            "/cache/ep-clamp.mp3",
            {
                start: 1048576,
                end: 2097151,
            },
        );
        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe(
            "bytes 1048576-2097151/2097152",
        );
        expect(fileStream.pipe).toHaveBeenCalledWith(res);
    });

    it("returns 500 when cached range stream errors before headers are sent", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-cache-err",
            title: "Episode Cache Error",
            guid: "guid-cache-err",
            audioUrl: "https://audio/ep-cache-err.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1000,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-cache-err.mp3");
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 0,
            end: 99,
        });
        mockFsStat.mockResolvedValueOnce({ size: 1000 });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-cache-err" },
            user: { id: "user-1" },
            headers: { range: "bytes=0-99" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        const cacheErrorHandler = fileStream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(cacheErrorHandler).toBeDefined();
        cacheErrorHandler(new Error("cache read failed"));

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to stream episode" });
    });

    it("streams cached full-file requests and ends on post-header cache errors", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-cache-full",
            title: "Episode Cache Full",
            guid: "guid-cache-full",
            audioUrl: "https://audio/ep-cache-full.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1200,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-cache-full.mp3");
        mockFsStat.mockResolvedValueOnce({ size: 1200 });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-cache-full" },
            user: { id: "user-1" },
            headers: { origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.headers["Content-Length"]).toBe(1200);
        expect(fileStream.pipe).toHaveBeenCalledWith(res);

        res.headersSent = true;
        const cacheErrorHandler = fileStream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(cacheErrorHandler).toBeDefined();
        cacheErrorHandler(new Error("stream broke after headers"));
        expect(res.end).toHaveBeenCalled();

        res.emit("close");
        expect(fileStream.destroy).toHaveBeenCalled();
    });

    it("returns 500 when cached full-file streams fail before headers are sent", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-cache-full-err",
            title: "Episode Cache Full Error",
            guid: "guid-cache-full-err",
            audioUrl: "https://audio/ep-cache-full-err.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1200,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-cache-full-err.mp3");
        mockFsStat.mockResolvedValueOnce({ size: 1200 });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-cache-full-err" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        const cacheErrorHandler = fileStream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(cacheErrorHandler).toBeDefined();
        cacheErrorHandler(new Error("cache full-file error"));

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to stream episode" });
    });

    it("ends ranged cached streams when errors occur after headers are sent", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-cache-range-end",
            title: "Episode Cache Range End",
            guid: "guid-cache-range-end",
            audioUrl: "https://audio/ep-cache-range-end.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1000,
        });
        getCachedFilePath.mockResolvedValueOnce(
            "/cache/ep-cache-range-end.mp3",
        );
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 0,
            end: 99,
        });
        mockFsStat.mockResolvedValueOnce({ size: 1000 });

        const fileStream = createStream();
        mockCreateReadStream.mockReturnValueOnce(fileStream);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-cache-range-end" },
            user: { id: "user-1" },
            headers: { range: "bytes=0-99" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        res.headersSent = true;
        const cacheErrorHandler = fileStream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(cacheErrorHandler).toBeDefined();
        cacheErrorHandler(new Error("cache range post-header error"));
        expect(res.end).toHaveBeenCalled();
    });

    it("limits stream diagnostics to cache and range flags when podcast debug mode is enabled", async () => {
        const originalDebug = process.env.PODCAST_DEBUG;
        process.env.PODCAST_DEBUG = "1";

        try {
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
                id: "ep-debug",
                title: "Episode Debug",
                guid: "guid-debug",
                audioUrl: "https://audio/ep-debug.mp3",
                mimeType: null,
                fileSize: null,
            });
            getCachedFilePath.mockResolvedValueOnce("/cache/ep-debug.mp3");
            mockFsStat.mockResolvedValueOnce({ size: 2048 });
            mockParseRangeHeader.mockReturnValueOnce({
                ok: true,
                start: 0,
                end: 127,
            });

            const fileStream = createStream();
            mockCreateReadStream.mockReturnValueOnce(fileStream);

            const req = {
                params: { podcastId: "pod-1", episodeId: "ep-debug" },
                user: { id: "user-1" },
                headers: {
                    range: "bytes=0-127",
                    "user-agent": "jest-agent",
                },
            } as any;
            const res = createRes();

            await streamHandler(req, res);

            expect(res.statusCode).toBe(206);
            expect(fileStream.pipe).toHaveBeenCalledWith(res);
            expect(mockStreamLog).toHaveBeenCalledWith(
                "Starting episode delivery",
                { source: "cache", ranged: true },
            );
            const calls = [
                ...mockStreamLog.mock.calls,
                ...jest.mocked(logger.debug).mock.calls,
            ];
            expect(inspect(calls, { depth: null })).not.toMatch(
                /ep-debug|jest-agent|bytes=0-127|guid-debug|Episode Debug/,
            );
        } finally {
            if (typeof originalDebug === "undefined") {
                delete process.env.PODCAST_DEBUG;
            } else {
                process.env.PODCAST_DEBUG = originalDebug;
            }
        }
    });
});
describe("streaming from RSS", () => {
    it("falls back to RSS streaming when cached file is empty", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-cache-empty",
            title: "Episode Cache Empty",
            guid: "guid-cache-empty",
            audioUrl: "https://audio/ep-cache-empty.mp3",
            mimeType: "audio/mpeg",
            fileSize: 3000,
        });
        getCachedFilePath.mockResolvedValueOnce("/cache/ep-cache-empty.mp3");
        mockFsStat.mockResolvedValueOnce({ size: 0 });

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: { "content-length": "3000" },
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-cache-empty" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(upstream.pipe).toHaveBeenCalledWith(res);
        expect(res.statusCode).toBe(200);
    });

    it("streams from rss and triggers background caching when uncached", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-2",
            title: "Episode Two",
            guid: "guid-2",
            audioUrl: "https://audio/ep-2.mp3",
            mimeType: "audio/mpeg",
            fileSize: null,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        isDownloading.mockReturnValueOnce(false);
        mockAxiosHead.mockResolvedValueOnce({
            headers: { "content-length": "12345" },
        });

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: { "content-length": "12345" },
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-2" },
            user: { id: "user-99" },
            headers: { origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(downloadInBackground).toHaveBeenCalledWith(
            "ep-2",
            "https://audio/ep-2.mp3",
            "user-99",
        );
        expect(prisma.podcastEpisode.update).toHaveBeenCalledWith({
            where: { id: "ep-2" },
            data: { fileSize: 12345 },
        });
        expect(res.statusCode).toBe(200);
        expect(res.headers["Content-Type"]).toBe("audio/mpeg");
        const getCallOptions = mockAxiosGet.mock.calls[0]?.[1] as
            Record<string, any> | undefined;
        expect(getCallOptions?.signal).toBeDefined();
        expect(upstream.pipe).toHaveBeenCalledWith(res);

        const streamErrorHandler = upstream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(streamErrorHandler).toBeDefined();
        streamErrorHandler(
            Object.assign(new Error("rss full stream error"), {
                code: "EIO",
            }),
        );
        expect(res.end).toHaveBeenCalled();

        res.emit("close");
        expect(upstream.destroy).toHaveBeenCalled();
    });

    it("proxies a video enclosure with its persisted content type", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-video",
            title: "Video Episode",
            guid: "guid-video",
            audioUrl: "https://media.example/episode.mp4",
            mimeType: "video/mp4",
            fileSize: 1000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: { "content-length": "1000" },
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-video" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.headers["Content-Type"]).toBe("video/mp4");
        expect(upstream.pipe).toHaveBeenCalledWith(res);
    });

    it("does not reflect arbitrary Origin with credentials on the authenticated stream", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-untrusted-origin",
            title: "Episode Untrusted Origin",
            guid: "guid-untrusted-origin",
            audioUrl: "https://audio.example/episode.mp3",
            mimeType: "audio/mpeg",
            fileSize: 1000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: { "content-length": "1000" },
        });

        const req = {
            params: {
                podcastId: "pod-1",
                episodeId: "ep-untrusted-origin",
            },
            user: { id: "user-1" },
            headers: { origin: "https://evil.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.headers["Access-Control-Allow-Origin"]).toBeUndefined();
        expect(res.headers["Access-Control-Allow-Credentials"]).toBeUndefined();
        expect(res.statusCode).toBe(200);
        expect(upstream.pipe).toHaveBeenCalledWith(res);
    });

    it("returns 500 when uncached full-file stream fails before headers", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-norange-fail",
            title: "Episode NoRange Fail",
            guid: "guid-norange-fail",
            audioUrl: "https://audio/ep-norange-fail.mp3",
            mimeType: "audio/mpeg",
            fileSize: null,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockAxiosHead.mockRejectedValueOnce(new Error("head failed"));
        mockAxiosGet.mockRejectedValueOnce(new Error("rss stream failed"));

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-norange-fail" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockAxiosHead).toHaveBeenCalledWith(
            "https://audio/ep-norange-fail.mp3",
            {
                maxRedirects: 0,
                timeout: 30000,
                signal: expect.any(AbortSignal),
            },
        );
        expect(downloadInBackground).toHaveBeenCalledWith(
            "ep-norange-fail",
            "https://audio/ep-norange-fail.mp3",
            "user-1",
        );
        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to stream episode",
        });
    });

    it("continues RSS streaming when HEAD lookup fails", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-head-fail",
            title: "Episode Head Fail",
            guid: "guid-head-fail",
            audioUrl: "https://audio/ep-head-fail.mp3",
            mimeType: "audio/mpeg",
            fileSize: null,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockAxiosHead.mockRejectedValueOnce(new Error("head failed"));

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: {},
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-head-fail" },
            user: { id: "user-2" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockAxiosHead).toHaveBeenCalledWith(
            "https://audio/ep-head-fail.mp3",
            {
                maxRedirects: 0,
                timeout: 30000,
                signal: expect.any(AbortSignal),
            },
        );
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(200);
        expect(upstream.pipe).toHaveBeenCalledWith(res);
    });

    it("returns 416 for invalid uncached range requests", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-invalid-range",
            title: "Episode Invalid Range",
            guid: "guid-invalid-range",
            audioUrl: "https://audio/ep-invalid-range.mp3",
            mimeType: "audio/mpeg",
            fileSize: 5000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockParseRangeHeader.mockReturnValueOnce({ ok: false });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-invalid-range" },
            user: { id: "user-1" },
            headers: { range: "bytes=99-20" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(416);
        expect(res.headers["Content-Range"]).toBe("bytes */5000");
        expect(res.end).toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("streams uncached range requests with 206 when upstream supports ranges", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-range-206",
            title: "Episode RSS Range 206",
            guid: "guid-rss-range-206",
            audioUrl: "https://audio/ep-rss-range-206.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 100,
            end: 199,
        });

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 206,
            data: upstream,
            headers: { "content-length": "100" },
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-rss-range-206" },
            user: { id: "user-1" },
            headers: { range: "bytes=100-199", origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        const rangedCallOptions = mockAxiosGet.mock.calls[0]?.[1] as
            Record<string, any> | undefined;
        expect(rangedCallOptions?.validateStatus(206)).toBe(true);
        expect(rangedCallOptions?.validateStatus(500)).toBe(false);

        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe("bytes 100-199/4000");
        expect(upstream.pipe).toHaveBeenCalledWith(res);

        const streamErrorHandler = upstream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(streamErrorHandler).toBeDefined();
        streamErrorHandler(
            Object.assign(new Error("rss error"), { code: "EPIPE" }),
        );
        expect(res.end).toHaveBeenCalled();

        res.emit("close");
        expect(upstream.destroy).toHaveBeenCalled();
    });

    it("streams uncached range requests with 200 when upstream ignores range", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-range-200",
            title: "Episode RSS Range 200",
            guid: "guid-rss-range-200",
            audioUrl: "https://audio/ep-rss-range-200.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 0,
            end: 99,
        });

        const upstream = createStream();
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            data: upstream,
            headers: {},
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-rss-range-200" },
            user: { id: "user-1" },
            headers: { range: "bytes=0-99", origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(200);
        // Content-Length is stringified for axios >=1.18's union header type.
        expect(res.headers["Content-Length"]).toBe("4000");
        expect(upstream.pipe).toHaveBeenCalledWith(res);
    });

    it("falls back to full RSS stream when ranged RSS request fails", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-range-fallback",
            title: "Episode RSS Range Fallback",
            guid: "guid-rss-range-fallback",
            audioUrl: "https://audio/ep-rss-range-fallback.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 50,
            end: 149,
        });

        const rangeError: any = new Error("range unsupported");
        rangeError.response = { status: 416 };
        const fallbackStream = createStream();
        mockAxiosGet.mockRejectedValueOnce(rangeError).mockResolvedValueOnce({
            status: 200,
            data: fallbackStream,
            headers: {},
        });

        const req = {
            params: {
                podcastId: "pod-1",
                episodeId: "ep-rss-range-fallback",
            },
            user: { id: "user-1" },
            headers: { range: "bytes=50-149", origin: "https://app.test" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockAxiosGet).toHaveBeenNthCalledWith(
            1,
            "https://audio/ep-rss-range-fallback.mp3",
            expect.objectContaining({
                headers: { Range: "bytes=50-149" },
                responseType: "stream",
            }),
        );
        expect(mockAxiosGet).toHaveBeenNthCalledWith(
            2,
            "https://audio/ep-rss-range-fallback.mp3",
            expect.objectContaining({
                responseType: "stream",
            }),
        );
        expect(res.statusCode).toBe(200);
        expect(res.headers["Content-Length"]).toBeUndefined();
        expect(fallbackStream.pipe).toHaveBeenCalledWith(res);

        const fallbackErrorHandler = fallbackStream.on.mock.calls.find(
            ([event]: [string]) => event === "error",
        )?.[1];
        expect(fallbackErrorHandler).toBeDefined();
        fallbackErrorHandler(
            Object.assign(new Error("fallback error"), { code: "EIO" }),
        );
        expect(res.end).toHaveBeenCalled();

        res.emit("close");
        expect(fallbackStream.destroy).toHaveBeenCalled();
    });

    it("returns early when ranged RSS request is canceled by the client", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-range-cancel",
            title: "Episode RSS Range Cancel",
            guid: "guid-rss-range-cancel",
            audioUrl: "https://audio/ep-rss-range-cancel.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 0,
            end: 99,
        });
        const cancelError = new Error("request canceled");
        mockAxiosGet.mockRejectedValueOnce(cancelError);
        mockAxiosIsCancel.mockImplementation(
            (error: unknown) => error === cancelError,
        );

        const req = {
            params: {
                podcastId: "pod-1",
                episodeId: "ep-rss-range-cancel",
            },
            user: { id: "user-1" },
            headers: { range: "bytes=0-99" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.writeHead).not.toHaveBeenCalled();
        expect(res.end).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalledWith(500);
    });

    it("returns early when full RSS request is canceled by the client", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-full-cancel",
            title: "Episode RSS Full Cancel",
            guid: "guid-rss-full-cancel",
            audioUrl: "https://audio/ep-rss-full-cancel.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        const cancelError = new Error("request canceled");
        mockAxiosGet.mockRejectedValueOnce(cancelError);
        mockAxiosIsCancel.mockImplementation(
            (error: unknown) => error === cancelError,
        );

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-rss-full-cancel" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.writeHead).not.toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalledWith(500);
    });

    it("returns 500 when full RSS stream fails unexpectedly", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-rss-full-fail",
            title: "Episode RSS Full Fail",
            guid: "guid-rss-full-fail",
            audioUrl: "https://audio/ep-rss-full-fail.mp3",
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        getCachedFilePath.mockResolvedValueOnce(null);
        mockAxiosGet.mockRejectedValueOnce(
            new Error("rss full request failed"),
        );
        mockAxiosIsCancel.mockReturnValue(false);

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-rss-full-fail" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to stream episode",
        });
    });

    it("blocks private podcast audio targets before uncached fetches", async () => {
        const audioUrl = "http://169.254.169.254/meta.mp3";
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-private",
            title: "Private Target",
            guid: "guid-private",
            audioUrl,
            mimeType: "audio/mpeg",
            fileSize: null,
        });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-private" },
            user: { id: "user-1" },
            headers: {},
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(502);
        expect(res.body).toEqual({
            error: "Upstream audio source not allowed",
        });
        expect(mockAxiosHead).not.toHaveBeenCalled();
        expect(mockAxiosGet).not.toHaveBeenCalledWith(
            audioUrl,
            expect.anything(),
        );
    });

    it("blocks private redirect targets during uncached range streaming", async () => {
        const audioUrl = "https://audio.example/episode.mp3";
        const privateUrl = "http://10.0.0.5/evil.mp3";
        const interimStream = createStream();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-private-redirect",
            title: "Private Redirect",
            guid: "guid-private-redirect",
            audioUrl,
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 100,
            end: 199,
        });
        mockAxiosGet.mockResolvedValueOnce({
            status: 302,
            data: interimStream,
            headers: { location: privateUrl },
        });

        const req = {
            params: {
                podcastId: "pod-1",
                episodeId: "ep-private-redirect",
            },
            user: { id: "user-1" },
            headers: { range: "bytes=100-199" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(res.statusCode).toBe(502);
        expect(res.body).toEqual({
            error: "Upstream audio source not allowed",
        });
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockAxiosGet).not.toHaveBeenCalledWith(
            privateUrl,
            expect.anything(),
        );
        expect(interimStream.destroy).toHaveBeenCalled();
    });

    it("preserves 206 range streaming across a public redirect", async () => {
        const audioUrl = "https://audio.example/episode.mp3";
        const cdnUrl = "https://cdn.example/episode.mp3";
        const interimStream = createStream();
        const upstream = createStream();
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "ep-public-redirect",
            title: "Public Redirect",
            guid: "guid-public-redirect",
            audioUrl,
            mimeType: "audio/mpeg",
            fileSize: 4000,
        });
        mockParseRangeHeader.mockReturnValueOnce({
            ok: true,
            start: 100,
            end: 199,
        });
        mockAxiosGet
            .mockResolvedValueOnce({
                status: 302,
                data: interimStream,
                headers: { location: cdnUrl },
            })
            .mockResolvedValueOnce({
                status: 206,
                data: upstream,
                headers: { "content-length": "100" },
            });

        const req = {
            params: { podcastId: "pod-1", episodeId: "ep-public-redirect" },
            user: { id: "user-1" },
            headers: { range: "bytes=100-199" },
        } as any;
        const res = createRes();

        await streamHandler(req, res);

        expect(mockAxiosGet).toHaveBeenNthCalledWith(
            2,
            cdnUrl,
            expect.objectContaining({
                headers: { Range: "bytes=100-199" },
                maxRedirects: 0,
            }),
        );
        expect(interimStream.destroy).toHaveBeenCalled();
        expect(res.statusCode).toBe(206);
        expect(res.headers["Content-Range"]).toBe("bytes 100-199/4000");
        expect(upstream.pipe).toHaveBeenCalledWith(res);
    });
});
describe("podcast progress and artwork", () => {
    const progressRequest = {
        params: { podcastId: "private-show", episodeId: "private-episode" },
        user: { id: "private-user", username: "private-name" },
        body: { currentTime: 3, duration: 15 },
    };

    it.each([
        { currentTime: -1 },
        { duration: -1 },
        { currentTime: "15" },
        { duration: Number.POSITIVE_INFINITY },
        { currentTime: Number.NaN },
        { isFinished: "false" },
        null,
    ])(
        "rejects malformed playback progress before database work (%#)",
        async (body) => {
            const res = createRes();
            await progressHandler({ ...progressRequest, body }, res);
            expect(res.statusCode).toBe(400);
            expect(prisma.$transaction).not.toHaveBeenCalled();
            expect(prisma.podcastProgress.upsert).not.toHaveBeenCalled();
        },
    );

    it("rejects an unavailable episode before saving progress", async () => {
        const res = createRes();
        await progressHandler(progressRequest, res);
        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Episode not found" });
        expect(prisma.podcastProgress.upsert).not.toHaveBeenCalled();
    });

    it.each([{ code: "P2034" }, { meta: { code: "40001" } }])(
        "rechecks access on a transaction abort (%#)",
        async (failure) => {
            prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
                id: "private-episode",
            });
            prisma.podcastProgress.upsert.mockRejectedValueOnce(failure);
            const res = createRes();
            await progressHandler(progressRequest, res);
            expect(res.statusCode).toBe(404);
            expect(prisma.$transaction).toHaveBeenCalledTimes(2);
            expect(prisma.podcastEpisode.findUnique).toHaveBeenCalledTimes(2);
            expect(prisma.podcastProgress.upsert).toHaveBeenCalledTimes(1);
        },
    );

    it("stops on the third serialization conflict", async () => {
        const res = createRes();
        prisma.$transaction.mockRejectedValue({ code: "P2034" });
        await progressHandler(progressRequest, res);
        expect(res.statusCode).toBe(500);
        expect(prisma.$transaction).toHaveBeenCalledTimes(3);
    });

    it("does not replay an ambiguous result or log progress inputs", async () => {
        const res = createRes();
        const failure = Object.assign(new Error("private-query"), {
            code: "P1001",
        });
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            id: "private-episode",
        });
        prisma.podcastProgress.upsert.mockRejectedValueOnce(failure);
        await progressHandler(progressRequest, res);
        expect(res.statusCode).toBe(500);
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        const calls = [mockStreamLog, logger.error, logger.debug].flatMap(
            (fn) => (jest.isMockFunction(fn) ? fn.mock.calls : []),
        );
        expect(
            inspect([calls, res.body], { depth: null }).includes("private-"),
        ).toBe(false);
    });

    it("updates and clears episode progress with error handling", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValue({ id: "ep-1" });
        const progressReq = {
            params: { podcastId: "pod-1", episodeId: "ep-1" },
            user: { id: "user-1", username: "alice" },
            body: { currentTime: 90, duration: 180, isFinished: false },
        } as any;
        const progressRes = createRes();
        await progressHandler(progressReq, progressRes);
        expect(progressRes.statusCode).toBe(200);
        expect(progressRes.body).toEqual({
            success: true,
            progress: {
                currentTime: 30,
                progress: 50,
                isFinished: false,
            },
        });

        prisma.podcastProgress.upsert.mockRejectedValueOnce(
            new Error("progress write failed"),
        );
        const progressErrRes = createRes();
        await progressHandler(progressReq, progressErrRes);
        expect(progressErrRes.statusCode).toBe(500);

        const clearReq = {
            params: { podcastId: "pod-1", episodeId: "ep-1" },
            user: { id: "user-1", username: "alice" },
        } as any;
        const clearRes = createRes();
        await clearProgressHandler(clearReq, clearRes);
        expect(clearRes.statusCode).toBe(200);
        expect(clearRes.body).toEqual({
            success: true,
            message: "Progress removed",
        });

        prisma.podcastProgress.deleteMany.mockRejectedValueOnce(
            new Error("delete failed"),
        );
        const clearErrRes = createRes();
        await clearProgressHandler(clearReq, clearErrRes);
        expect(clearErrRes.statusCode).toBe(500);
    });

    it("serves cached and fetched similar podcast recommendations", async () => {
        prisma.podcast.findUnique.mockResolvedValue({
            id: "pod-1",
            title: "Original Show",
            description: "Description",
            author: "Host",
        });
        prisma.podcastRecommendation.findMany.mockResolvedValueOnce([
            {
                podcastId: "pod-1",
                recommendedId: "ext-1",
                title: "Cached Similar",
                author: "Host A",
                description: "Cached",
                coverUrl: "https://img/cached.jpg",
                episodeCount: 10,
                feedUrl: "https://feed/cached.xml",
                itunesId: "101",
                score: 8,
            },
        ]);

        const cachedReq = { params: { id: "pod-1" } } as any;
        const cachedRes = createRes();
        await similarHandler(cachedReq, cachedRes);
        expect(cachedRes.statusCode).toBe(200);
        expect(cachedRes.body).toEqual([
            expect.objectContaining({ id: "ext-1", title: "Cached Similar" }),
        ]);

        prisma.podcastRecommendation.findMany.mockResolvedValueOnce([]);
        getSimilarPodcasts.mockResolvedValueOnce([
            {
                collectionId: 202,
                collectionName: "iTunes Similar",
                artistName: "Host B",
                artworkUrl600: "https://img/itunes-600.jpg",
                artworkUrl100: "https://img/itunes-100.jpg",
                trackCount: 15,
                feedUrl: "https://feed/itunes.xml",
            },
        ]);

        const itunesRes = createRes();
        await similarHandler(cachedReq, itunesRes);
        expect(prisma.podcastRecommendation.deleteMany).toHaveBeenCalledWith({
            where: { podcastId: "pod-1" },
        });
        expect(prisma.podcastRecommendation.createMany).toHaveBeenCalled();
        expect(itunesRes.statusCode).toBe(200);
        expect(itunesRes.body).toEqual([
            expect.objectContaining({ id: "202", title: "iTunes Similar" }),
        ]);

        prisma.podcastRecommendation.findMany.mockResolvedValueOnce([]);
        getSimilarPodcasts.mockRejectedValueOnce(new Error("itunes down"));
        const emptyRes = createRes();
        await similarHandler(cachedReq, emptyRes);
        expect(emptyRes.statusCode).toBe(200);
        expect(emptyRes.body).toEqual([]);
    });

    it("returns not-found and server-error responses for similar podcast lookups", async () => {
        const req = { params: { id: "pod-missing" } } as any;

        prisma.podcast.findUnique.mockResolvedValueOnce(null);
        const notFoundRes = createRes();
        await similarHandler(req, notFoundRes);
        expect(notFoundRes.statusCode).toBe(404);
        expect(notFoundRes.body).toEqual({ error: "Podcast not found" });

        prisma.podcast.findUnique.mockRejectedValueOnce(
            new Error("similar lookup failed"),
        );
        const errorRes = createRes();
        await similarHandler(req, errorRes);
        expect(errorRes.statusCode).toBe(500);
        expect(errorRes.body).toEqual({
            error: "Failed to fetch similar podcasts",
        });
    });

    it("responds to cover preflight routes with CORS headers", async () => {
        const podcastReq = {
            params: { id: "pod-1" },
            headers: { origin: "https://app.test" },
        } as any;
        const podcastRes = createRes();
        await podcastCoverOptionsHandler(podcastReq, podcastRes);

        expect(podcastRes.statusCode).toBe(204);
        expect(
            podcastRes.headers["Access-Control-Allow-Origin"],
        ).toBeUndefined();
        expect(
            podcastRes.headers["Access-Control-Allow-Credentials"],
        ).toBeUndefined();
        expect(podcastRes.headers["Access-Control-Allow-Methods"]).toBe(
            "GET, OPTIONS",
        );
        expect(podcastRes.headers["Access-Control-Allow-Headers"]).toBe(
            "Content-Type",
        );
        expect(podcastRes.headers["Access-Control-Max-Age"]).toBe("86400");

        const episodeReq = {
            params: { episodeId: "ep-1" },
            headers: {},
        } as any;
        const episodeRes = createRes();
        await episodeCoverOptionsHandler(episodeReq, episodeRes);
        expect(episodeRes.statusCode).toBe(204);
        expect(
            episodeRes.headers["Access-Control-Allow-Origin"],
        ).toBeUndefined();
        expect(
            episodeRes.headers["Access-Control-Allow-Credentials"],
        ).toBeUndefined();
        expect(episodeRes.headers["Access-Control-Allow-Methods"]).toBe(
            "GET, OPTIONS",
        );
        expect(episodeRes.headers["Access-Control-Allow-Headers"]).toBe(
            "Content-Type",
        );
        expect(episodeRes.headers["Access-Control-Max-Age"]).toBe("86400");
    });

    it("handles podcast and episode cover serving branches", async () => {
        const req = {
            params: { id: "pod-1", episodeId: "ep-1" },
            headers: { origin: "https://app.test" },
        } as any;

        prisma.podcast.findUnique
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({
                localCoverPath: "/cache/podcast-cover.jpg",
                imageUrl: "https://img/pod.jpg",
            })
            .mockResolvedValueOnce({
                localCoverPath: null,
                imageUrl: "https://img/remote-pod.jpg",
            })
            .mockResolvedValueOnce({
                localCoverPath: null,
                imageUrl: null,
            });

        const notFoundRes = createRes();
        await coverHandler(req, notFoundRes);
        expect(notFoundRes.statusCode).toBe(404);

        const localRes = createRes();
        await coverHandler(req, localRes);
        expect(localRes.sentFile).toBe("podcast-cover.jpg");
        expect(localRes.sentFileOptions).toEqual({
            dotfiles: "ignore",
            root: "/cache",
        });

        const redirectRes = createRes();
        await coverHandler(
            { ...req, query: { token: "listener" } },
            redirectRes,
        );
        expect(redirectRes.redirectedTo).toBe(
            "/api/library/cover-art?url=https%3A%2F%2Fimg%2Fremote-pod.jpg&token=listener",
        );

        const missingRes = createRes();
        await coverHandler(req, missingRes);
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.body).toEqual({ error: "Cover not found" });

        prisma.podcastEpisode.findUnique
            .mockResolvedValueOnce({
                localCoverPath: "/cache/episode-cover.jpg",
                imageUrl: null,
            })
            .mockResolvedValueOnce(null);

        const epLocalRes = createRes();
        await episodeCoverHandler(req, epLocalRes);
        expect(epLocalRes.sentFile).toBe("episode-cover.jpg");

        const epMissingRes = createRes();
        await episodeCoverHandler(req, epMissingRes);
        expect(epMissingRes.statusCode).toBe(404);
        expect(epMissingRes.body).toEqual({ error: "Episode not found" });
    });

    it("redirects episode cover lookups to the cover-art proxy when no local cache exists", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            localCoverPath: null,
            imageUrl: "https://img/remote-episode-cover.jpg",
        });

        const req = {
            params: { episodeId: "ep-redirect" },
            query: { size: "300", token: "listener" },
            headers: {},
        } as any;
        const res = createRes();

        await episodeCoverHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.redirectedTo).toBe(
            "/api/library/cover-art?url=https%3A%2F%2Fimg%2Fremote-episode-cover.jpg&size=300&token=listener",
        );
    });

    it("returns cover-not-found when an episode has no local or remote cover image", async () => {
        prisma.podcastEpisode.findUnique.mockResolvedValueOnce({
            localCoverPath: null,
            imageUrl: null,
        });

        const req = {
            params: { episodeId: "ep-cover-missing" },
            headers: {},
        } as any;
        const res = createRes();

        await episodeCoverHandler(req, res);

        expect(res.statusCode).toBe(404);
        expect(res.body).toEqual({ error: "Cover not found" });
    });

    it("returns 500 for podcast and episode cover handler failures", async () => {
        prisma.podcast.findUnique.mockRejectedValueOnce(
            new Error("podcast cover read failed"),
        );
        const podcastReq = {
            params: { id: "pod-err" },
            headers: {},
        } as any;
        const podcastRes = createRes();
        await coverHandler(podcastReq, podcastRes);

        expect(podcastRes.statusCode).toBe(500);
        expect(podcastRes.body).toEqual({
            error: "Failed to serve cover",
        });

        prisma.podcastEpisode.findUnique.mockRejectedValueOnce(
            new Error("episode cover read failed"),
        );
        const episodeReq = {
            params: { episodeId: "ep-err" },
            headers: {},
        } as any;
        const episodeRes = createRes();
        await episodeCoverHandler(episodeReq, episodeRes);

        expect(episodeRes.statusCode).toBe(500);
        expect(episodeRes.body).toEqual({
            error: "Failed to serve cover",
        });
    });
});
