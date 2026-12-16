import express from "express";
import request from "supertest";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import podcasts from "../src/routes/podcasts";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({
    requireAuth: jest.fn(),
    requireAuthOrToken: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/services/podcastCache", () => ({ podcastCacheService: {} }));
jest.mock("../src/services/podcastDownload", () => ({
    getCachedFilePath: jest.fn(),
    getDownloadProgress: () => null,
    isDownloading: () => false,
}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const app = express();
app.use(express.json());
app.use(
    "/podcasts/:listener",
    (req, _res, next) => {
        Object.assign(req, { user: { id: req.params.listener } });
        next();
    },
    podcasts,
);

let mockAbortDownloadRemoval = false;
let mockBeforeProgress: (() => Promise<void>) | undefined;

// Coordinate independent Prisma transactions at the final cleanup or write boundary.
jest.mock("../src/utils/db", () => {
    const original =
        jest.requireActual<typeof import("../src/utils/db")>("../src/utils/db");
    const prisma = original.prisma.$extends({
        query: {
            podcastDownload: {
                deleteMany({ args, query }) {
                    if (mockAbortDownloadRemoval)
                        throw new Error("synthetic cleanup failure");
                    return query(args);
                },
            },
            podcastProgress: {
                async upsert({ args, query }) {
                    const before = mockBeforeProgress;
                    mockBeforeProgress = undefined;
                    await before?.();
                    return query(args);
                },
            },
        },
    });
    return { ...original, prisma };
});

function progress(userId: string, show = "show") {
    return `/podcasts/${userId}/${show}/episodes/ep/progress`;
}

function unsubscribe(userId: string) {
    return request(app).delete(`/podcasts/${userId}/show/unsubscribe`);
}

async function seedListener(id: string) {
    await prisma.user.create({
        data: {
            id,
            username: id,
            podcastSubscriptions: { create: { podcastId: "show" } },
            podcastProgress: {
                create: { episodeId: "ep", currentTime: 15, duration: 30 },
            },
            podcastDownloads: {
                create: {
                    episodeId: "ep",
                    localPath: "simulated-episode",
                    fileSizeMb: 1,
                },
            },
        },
    });
}

async function listenerRows(userId: string) {
    const where = { userId };
    return {
        subscriptions: await prisma.podcastSubscription.count({ where }),
        progress: await prisma.podcastProgress.count({ where }),
        downloads: await prisma.podcastDownload.count({ where }),
    };
}

const allRows = { subscriptions: 1, progress: 1, downloads: 1 };
const noRows = { subscriptions: 0, progress: 0, downloads: 0 };

suite("podcast listener state", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.podcast.create({
            data: {
                id: "show",
                title: "Show",
                feedUrl: "https://feed.invalid/show",
                episodes: {
                    create: {
                        id: "ep",
                        guid: "episode-guid",
                        title: "Episode",
                        audioUrl: "https://feed.invalid/episode.mp3",
                        duration: 30,
                        publishedAt: new Date("2026-01-31T00:00:00Z"),
                    },
                },
            },
        });
    });
    afterEach(() => {
        mockAbortDownloadRemoval = false;
        mockBeforeProgress = undefined;
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("rolls back failed cleanup so the same unsubscribe can succeed", async () => {
        await seedListener("retry");
        mockAbortDownloadRemoval = true;
        expect((await unsubscribe("retry")).status).toBe(500);
        mockAbortDownloadRemoval = false;
        expect(await listenerRows("retry")).toEqual(allRows);
        expect((await unsubscribe("retry")).status).toBe(200);
        expect(await listenerRows("retry")).toEqual(noRows);
    });

    it("removes only the departing listener and retains a 404 on repetition", async () => {
        await seedListener("depart");
        await seedListener("stay");
        expect((await unsubscribe("depart")).status).toBe(200);
        expect((await unsubscribe("depart")).status).toBe(404);
        expect(await listenerRows("depart")).toEqual(noRows);
        expect(await listenerRows("stay")).toEqual(allRows);
    });

    it("rejects late saves after the listener unsubscribes", async () => {
        await seedListener("late");
        expect((await unsubscribe("late")).status).toBe(200);
        const result = await request(app)
            .post(progress("late"))
            .send({ currentTime: 2, duration: 30 });
        expect(result.status).toBe(404);
        expect(await listenerRows("late")).toEqual(noRows);
    });

    it("rejects a save if unsubscribe commits after the access check", async () => {
        await seedListener("racing");
        let removal: number | undefined;
        mockBeforeProgress = async () => {
            removal = (await unsubscribe("racing")).status;
        };
        const result = await request(app)
            .post(progress("racing"))
            .send({ currentTime: 2, duration: 30 });
        expect(removal).toBe(200);
        expect(result.status).toBe(404);
        expect(await listenerRows("racing")).toEqual(noRows);
    });

    it("rejects mismatched writes and keeps deletes idempotent and scoped", async () => {
        await seedListener("wrong");
        const path = progress("wrong", "different");
        expect((await request(app).delete(path)).status).toBe(200);
        expect(await listenerRows("wrong")).toEqual(allRows);
        expect(
            (await request(app).post(path).send({ currentTime: 8 })).status,
        ).toBe(404);
        const row = await prisma.podcastProgress.findFirst({
            where: { userId: "wrong" },
        });
        expect(row?.currentTime).toBe(15);
    });

    it("preserves partial saves, progress shape and reset", async () => {
        await seedListener("owner");
        const path = progress("owner");
        const result = await request(app).post(path).send({ currentTime: 7.5 });
        expect(result.status).toBe(200);
        expect(result.body).toEqual({
            success: true,
            progress: { currentTime: 7.5, progress: 25, isFinished: false },
        });
        expect((await request(app).delete(path)).status).toBe(200);
        expect((await request(app).delete(path)).status).toBe(200);
        expect(await listenerRows("owner")).toEqual({
            ...allRows,
            progress: 0,
        });
    });
});
