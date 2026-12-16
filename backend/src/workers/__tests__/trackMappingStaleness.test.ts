import type { Prisma } from "@prisma/client";

function candidate(id: string, provider: "tidal" | "youtube" = "tidal") {
    return {
        id,
        trackId: "local-" + id,
        trackTidalId: provider === "tidal" ? "tidal-" + id : null,
        trackYtMusicId: provider === "youtube" ? "video-" + id : null,
    };
}

function loadWorker(trackMappingStalenessIntervalMs = 1000) {
    const logger = {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        child: jest.fn(),
        debug: jest.fn(),
    };
    logger.child.mockReturnValue(logger);
    const findMany = jest.fn().mockResolvedValue([]);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    jest.doMock("../../utils/logger", () => ({ logger }));
    jest.doMock("../../utils/db", () => ({
        prisma: { trackMapping: { findMany, updateMany } },
    }));
    jest.doMock("../../config", () => ({
        config: { workers: { trackMappingStalenessIntervalMs } },
    }));
    const {
        startTrackMappingStalenessWorker: start,
        stopTrackMappingStalenessWorker: stop,
    } = jest.requireActual<typeof import("../trackMappingStaleness")>(
        "../trackMappingStaleness",
    );
    const timer = jest.spyOn(global, "setInterval");
    return { logger, findMany, updateMany, start, stop, timer };
}

const missing = {
    stale: false,
    OR: [
        { trackTidalId: { not: null }, trackTidal: { isNot: {} } },
        { trackYtMusicId: { not: null }, trackYtMusic: { isNot: {} } },
    ],
} satisfies Prisma.TrackMappingWhereInput;

beforeEach(() => {
    jest.useFakeTimers();
});
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    jest.resetModules();
});

it("starts once, uses the configured interval and stops the timer", async () => {
    const worker = loadWorker(1500);
    worker.start();
    worker.start();
    expect(worker.timer).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1499);
    expect(worker.findMany).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(worker.findMany).toHaveBeenCalledTimes(2);
    worker.stop();
    worker.stop();
    expect(jest.getTimerCount()).toBe(0);
});

it("filters missing targets before the page limit and rechecks each exact link", async () => {
    const worker = loadWorker();
    const first = candidate("a");
    const second = candidate("b", "youtube");
    worker.findMany.mockResolvedValueOnce([first, second]);
    worker.updateMany.mockResolvedValueOnce({ count: 0 });
    worker.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(worker.findMany).toHaveBeenCalledWith({
        where: missing,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: 100,
        select: {
            id: true,
            createdAt: true,
            trackId: true,
            trackTidalId: true,
            trackYtMusicId: true,
        },
    });
    expect(worker.updateMany.mock.calls).toEqual(
        [first, second].map((row) => [
            {
                where: { ...missing, ...row },
                data: { stale: true, staleAt: expect.any(Date) },
            },
        ]),
    );
    expect(worker.logger.info).toHaveBeenCalledWith(
        "Track mapping check complete",
        { marked: 1, failed: 0 },
    );
    worker.stop();
});

it("does not repeat healthy rows or carry an offset when pending records drain", async () => {
    const worker = loadWorker();
    const healthy = Array.from({ length: 100 }, (_, i) => candidate(String(i)));
    const pending = Array.from({ length: 101 }, (_, i) =>
        candidate("missing-" + i),
    );
    worker.findMany.mockImplementation(async ({ where, take }) => {
        const rows = where.OR ? pending : [...healthy, ...pending];
        return rows.slice(0, take);
    });
    worker.updateMany.mockImplementation(async ({ where }) => {
        const idx = pending.findIndex((r) => r.id === where.id);
        if (idx < 0) throw new Error("unexpected healthy row");
        pending.splice(idx, 1);
        return { count: 1 };
    });
    worker.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(pending).toHaveLength(1);
    worker.stop();
    worker.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(pending).toHaveLength(0);
    expect(worker.updateMany).toHaveBeenCalledTimes(101);
    worker.stop();
});

it("advances past a failed page with tied creation times and wraps", async () => {
    const worker = loadWorker();
    const createdAt = new Date("2026-01-01T00:00:00.000Z");
    const blocked = Array.from({ length: 100 }, (_, i) => ({
        ...candidate("first-" + String(i).padStart(2, "0")),
        createdAt,
    }));
    const last = { ...candidate("last"), createdAt };
    worker.findMany.mockImplementation(async ({ where }) =>
        where.AND ? [last] : blocked,
    );
    worker.updateMany.mockImplementation(async ({ where }) => {
        if (where.id !== last.id) throw new Error("row unavailable");
        return { count: 1 };
    });
    worker.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(worker.findMany.mock.calls[1][0].where).toEqual({
        ...missing,
        AND: [
            {
                OR: [
                    { createdAt: { gt: createdAt } },
                    { createdAt, id: { gt: "first-99" } },
                ],
            },
        ],
    });
    expect(worker.updateMany.mock.calls[100][0].where.id).toBe(last.id);
    await jest.advanceTimersByTimeAsync(1000);
    expect(worker.findMany.mock.calls[2][0].where).toEqual(missing);
    expect(worker.updateMany).toHaveBeenCalledTimes(201);
    worker.stop();
});

it("does not widen an update for a malformed candidate", async () => {
    const worker = loadWorker();
    worker.findMany.mockResolvedValueOnce([
        { ...candidate("a"), id: undefined },
        { ...candidate("b"), trackTidalId: null },
        { ...candidate("c"), trackId: undefined },
        candidate("d"),
    ]);
    worker.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(worker.updateMany).toHaveBeenCalledTimes(1);
    expect(worker.updateMany.mock.calls[0][0].where.id).toBe("d");
    expect(worker.logger.warn).toHaveBeenCalledWith(
        "Track mapping check incomplete",
        { marked: 1, failed: 3 },
    );
    worker.stop();
});

it("continues after one update fails and counts only successful updates", async () => {
    const worker = loadWorker();
    worker.findMany.mockResolvedValueOnce([
        candidate("a"),
        candidate("b", "youtube"),
    ]);
    worker.updateMany.mockRejectedValueOnce(new Error("private row details"));
    worker.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(worker.updateMany).toHaveBeenCalledTimes(2);
    expect(worker.logger.warn).toHaveBeenCalledWith(
        "Track mapping check incomplete",
        { marked: 1, failed: 1 },
    );
    worker.stop();
});

it("retries a failed read next time without logging its details", async () => {
    const worker = loadWorker();
    worker.findMany.mockRejectedValueOnce(new Error("private query details"));
    worker.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(worker.logger.error).toHaveBeenCalledWith(
        "Track mapping check failed",
    );
    expect(worker.findMany).toHaveBeenCalledTimes(2);
    expect(worker.updateMany).not.toHaveBeenCalled();
    worker.stop();
});

it("skips concurrent checks across ticks and restarts", async () => {
    const worker = loadWorker();
    let resolveRead: (rows: unknown[]) => void = () => {};
    worker.findMany.mockReturnValueOnce(
        new Promise((resolve) => {
            resolveRead = resolve;
        }),
    );
    worker.start();
    await jest.advanceTimersByTimeAsync(1000);
    worker.stop();
    worker.start();
    expect(worker.findMany).toHaveBeenCalledTimes(1);
    resolveRead([]);
    await jest.advanceTimersByTimeAsync(1000);
    expect(worker.findMany).toHaveBeenCalledTimes(2);
    worker.stop();
});
