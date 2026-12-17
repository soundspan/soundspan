import { Request, Response } from "express";

jest.mock("../../middleware/auth", () => ({
    requireAuthOrToken: (_req: Request, _res: Response, next: () => void) =>
        next(),
    requireAdmin: (_req: Request, _res: Response, next: () => void) => next(),
}));

jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn().mockReturnThis(),
    },
}));

jest.mock("../../config", () => ({
    config: {
        discover: {
            mode: "recommendation",
        },
        music: {
            musicPath: "/music",
        },
    },
}));

jest.mock("../../utils/db", () => ({
    prisma: {},
}));

jest.mock("../../services/lastfm", () => ({
    lastFmService: {
        getTopChartArtists: jest.fn(),
    },
}));

jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: jest.fn(),
}));

jest.mock("../../services/lidarr", () => ({
    lidarrService: {},
}));

jest.mock("../../workers/queues", () => ({
    discoverQueue: {
        getJobs: jest.fn(),
        add: jest.fn(),
        getJob: jest.fn(),
    },
    scanQueue: {
        add: jest.fn(),
    },
}));

jest.mock("../../services/discovery", () => ({
    discoveryRecommendationsService: {
        getCurrentPlaylist: jest.fn(),
    },
}));

import router from "../discover";
import { discoverQueue } from "../../workers/queues";
import { discoveryRecommendationsService } from "../../services/discovery";

const mockDiscoverQueueGetJobs = discoverQueue.getJobs as jest.Mock;
const mockDiscoverQueueAdd = discoverQueue.add as jest.Mock;
const mockDiscoverQueueGetJob = discoverQueue.getJob as jest.Mock;
const mockGetCurrentPlaylist =
    discoveryRecommendationsService.getCurrentPlaylist as jest.Mock;

function getRouteHandler(
    path: string,
    method: "get" | "post" | "delete" | "patch",
) {
    const layer = (router as any).stack.find(
        (entry: any) =>
            entry.route?.path === path && entry.route?.methods?.[method],
    );
    if (!layer) {
        throw new Error(`Route not found: ${method.toUpperCase()} ${path}`);
    }
    return layer.route.stack[layer.route.stack.length - 1].handle;
}

function createRes() {
    const res: any = {
        statusCode: 200,
        body: undefined as unknown,
        status: jest.fn(function (code: number) {
            res.statusCode = code;
            return res;
        }),
        json: jest.fn(function (payload: unknown) {
            res.body = payload;
            return res;
        }),
    };
    return res;
}

describe("discover recommendation-mode compatibility", () => {
    const batchStatusHandler = getRouteHandler("/batch-status", "get");
    const generateHandler = getRouteHandler("/generate", "post");
    const currentHandler = getRouteHandler("/current", "get");
    const generateStatusHandler = getRouteHandler(
        "/generate/status/:jobId",
        "get",
    );

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it("maps active discover queue job to generating batch status", async () => {
        const activeJob = {
            id: "job-1",
            data: { userId: "user-1" },
            getState: jest.fn().mockResolvedValue("active"),
            progress: jest.fn().mockReturnValue(42.4),
        };
        mockDiscoverQueueGetJobs.mockResolvedValue([activeJob]);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await batchStatusHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(
            expect.objectContaining({
                active: true,
                status: "generating",
                batchId: "job-1",
                progress: 42,
                completed: 42,
                failed: 0,
                total: 100,
                queueState: "active",
            }),
        );
    });

    it("returns 500 when batch-status queue inspection fails", async () => {
        mockDiscoverQueueGetJobs.mockRejectedValueOnce(new Error("queue down"));

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await batchStatusHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get batch status" });
    });

    it("clamps non-integer queue progress into 0-100 bounds", async () => {
        const activeJob = {
            id: "job-overflow",
            data: { userId: "user-1" },
            getState: jest.fn().mockResolvedValue("active"),
            progress: jest.fn().mockReturnValue(133.7),
        };
        mockDiscoverQueueGetJobs.mockResolvedValue([activeJob]);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await batchStatusHandler(req, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.progress).toBe(100);
        expect(res.body.completed).toBe(100);
    });

    it("returns conflict when recommendation generation is already queued", async () => {
        const waitingJob = {
            id: "job-existing",
            data: { userId: "user-1" },
            getState: jest.fn().mockResolvedValue("waiting"),
        };
        mockDiscoverQueueGetJob.mockResolvedValue(waitingJob);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await generateHandler(req, res);

        expect(res.statusCode).toBe(409);
        expect(res.body).toEqual({
            error: "Generation already in progress",
            jobId: "job-existing",
            status: "waiting",
        });
        expect(mockDiscoverQueueAdd).not.toHaveBeenCalled();
    });

    it("continues queuing when stale-manual-job remove fails", async () => {
        const staleJob = {
            id: "job-stale-fail",
            data: { userId: "user-1" },
            getState: jest.fn().mockResolvedValue("failed"),
            remove: jest.fn().mockRejectedValue(new Error("remove failed")),
        };
        mockDiscoverQueueGetJob.mockResolvedValueOnce(staleJob);
        mockDiscoverQueueAdd.mockResolvedValueOnce({
            id: "job-after-remove-fail",
        });

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await generateHandler(req, res);

        expect(staleJob.remove).toHaveBeenCalledTimes(1);
        expect(mockDiscoverQueueAdd).toHaveBeenCalledTimes(1);
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            message: "Discover Weekly recommendation generation started",
            jobId: "job-after-remove-fail",
        });
    });

    it("returns 500 when queue add fails while generating recommendations", async () => {
        mockDiscoverQueueGetJob.mockResolvedValueOnce(null);
        mockDiscoverQueueAdd.mockRejectedValueOnce(new Error("enqueue failed"));

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();
        await generateHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to start generation" });
    });

    it("returns 500 when generation status lookup throws", async () => {
        mockDiscoverQueueGetJob.mockRejectedValueOnce(
            new Error("lookup failed"),
        );

        const req = { params: { jobId: "job-err" } } as any;
        const res = createRes();
        await generateStatusHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({ error: "Failed to get job status" });
    });

    it("returns recommendation playlist from recommendation service", async () => {
        const playlist = {
            weekStart: "2026-02-09T00:00:00.000Z",
            weekEnd: "2026-02-15T23:59:59.999Z",
            tracks: [
                {
                    id: "track-1",
                    title: "Song",
                    artist: "Artist",
                    album: "Album",
                    sourceType: "local",
                },
            ],
            unavailable: [],
            totalCount: 1,
            unavailableCount: 0,
        };
        mockGetCurrentPlaylist.mockResolvedValue(playlist);

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await currentHandler(req, res);

        expect(mockGetCurrentPlaylist).toHaveBeenCalledWith("user-1");
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual(playlist);
    });

    it("returns 500 when recommendation playlist retrieval fails", async () => {
        mockGetCurrentPlaylist.mockRejectedValueOnce(new Error("boom"));

        const req = { user: { id: "user-1" } } as any;
        const res = createRes();

        await currentHandler(req, res);

        expect(res.statusCode).toBe(500);
        expect(res.body).toEqual({
            error: "Failed to get Discover Weekly playlist",
        });
    });
});
