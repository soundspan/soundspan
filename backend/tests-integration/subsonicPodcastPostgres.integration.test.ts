import express from "express";
import request from "supertest";
import type { Client } from "pg";
import podcasts from "../src/routes/podcasts";
import subsonic from "../src/routes/subsonic";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

function mockListener(
    req: express.Request,
    _res: express.Response,
    next: express.NextFunction,
) {
    const id = req.get("x-test-user");
    if (!id) throw new Error("Missing x-test-user");
    req.user = { id, username: id, role: "user" };
    next();
}
jest.mock("../src/middleware/auth", () => ({
    requireAuth: mockListener,
    requireAuthOrToken: mockListener,
}));
jest.mock("../src/middleware/subsonicAuth", () => ({
    requireSubsonicAuth: mockListener,
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/workers/queues", () => ({}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));
jest.mock("../src/services/audioStreaming", () => ({}));
jest.mock("../src/services/podcastCache", () => ({ podcastCacheService: {} }));
jest.mock("../src/services/podcastDownload", () => ({
    getCachedFilePath: jest.fn(),
    getDownloadProgress: () => null,
    isDownloading: () => false,
}));

let mockBeforeProgress: (() => Promise<void>) | undefined;

// Let another request commit between the read and the write of a decision.
jest.mock("../src/utils/db", () => {
    const original =
        jest.requireActual<typeof import("../src/utils/db")>("../src/utils/db");
    const prisma = original.prisma.$extends({
        query: {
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

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const app = express();
app.use(express.json());
app.use("/podcasts", podcasts);
app.use("/rest", subsonic);

async function rest(
    listener: string,
    path: string,
    query: Record<string, string> = {},
) {
    const response = await request(app)
        .get(`/rest/${path}`)
        .set("x-test-user", listener)
        .query({ f: "json", ...query })
        .expect(200);
    return response.body["subsonic-response"];
}

function saveOnWeb(listener: string, body: object) {
    return request(app)
        .post("/podcasts/show/episodes/ep/progress")
        .set("x-test-user", listener)
        .send(body)
        .expect(200);
}

function progressOf(userId: string) {
    return prisma.podcastProgress.findUnique({
        where: { userId_episodeId: { userId, episodeId: "ep" } },
        select: { currentTime: true, duration: true, isFinished: true },
    });
}

async function seed() {
    await prisma.user.createMany({
        data: ["a", "b", "stranger"].map((id) => ({ id, username: id })),
    });
    await prisma.podcast.create({
        data: {
            id: "show",
            title: "Show",
            feedUrl: "https://feed.invalid/show",
            subscriptions: { create: [{ userId: "a" }, { userId: "b" }] },
            episodes: {
                create: ["ep", "older"].map((id, index) => ({
                    id,
                    guid: id,
                    title: id,
                    audioUrl: `https://feed.invalid/${id}.mp3`,
                    duration: 3_600,
                    publishedAt: new Date(Date.UTC(2026, 0, 31 - index)),
                })),
            },
        },
    });
}

suite("Subsonic podcast progress", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seed();
    });
    beforeEach(async () => {
        mockBeforeProgress = undefined;
        await prisma.podcastProgress.deleteMany();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("shares positions with the web player in both directions", async () => {
        await rest("a", "createBookmark", { id: "pe-ep", position: "600500" });
        const page = await request(app)
            .get("/podcasts/show")
            .set("x-test-user", "a")
            .expect(200);
        expect(page.body.episodes[0].progress).toMatchObject({
            currentTime: 600.5,
            isFinished: false,
        });

        await saveOnWeb("a", { currentTime: 900, duration: 3_590 });
        const { bookmarks } = await rest("a", "getBookmarks");
        expect(bookmarks.bookmark).toMatchObject([
            { position: 900_000, entry: { id: "pe-ep" } },
        ]);
    });

    it("keeps two subscribers of one show apart", async () => {
        await saveOnWeb("a", { currentTime: 200, duration: 3_600 });
        await saveOnWeb("b", { currentTime: 700, duration: 3_600 });
        for (const [listener, position] of [
            ["a", 200_000],
            ["b", 700_000],
        ] as const) {
            const show = await rest(listener, "getPodcasts", { id: "pc-show" });
            const newest = await rest(listener, "getNewestPodcasts");
            const saved = await rest(listener, "getBookmarks");
            expect([
                show.podcasts.channel[0].episode[0].bookmarkPosition,
                newest.newestPodcasts.episode[0].bookmarkPosition,
                saved.bookmarks.bookmark[0].entry.bookmarkPosition,
            ]).toEqual([position, position, position]);
        }
        await rest("a", "deleteBookmark", { id: "pe-ep" });
        expect(await progressOf("a")).toBeNull();
        expect((await progressOf("b"))?.currentTime).toBe(700);
    });

    it("orders episodes and hides them without a subscription", async () => {
        const show = await rest("a", "getPodcasts");
        expect(
            show.podcasts.channel[0].episode.map(
                ({ id }: { id: string }) => id,
            ),
        ).toEqual(["pe-ep", "pe-older"]);
        const newest = await rest("a", "getNewestPodcasts", { count: "1" });
        expect(newest.newestPodcasts.episode).toHaveLength(1);

        expect(
            (await rest("stranger", "getPodcasts")).podcasts.channel,
        ).toEqual([]);
        for (const [path, query] of [
            ["getPodcasts", { id: "pc-show" }],
            ["stream", { id: "pe-ep" }],
            ["download", { id: "pe-ep" }],
            ["getCoverArt", { id: "pe-ep" }],
            ["createBookmark", { id: "pe-ep", position: "1000" }],
            ["deleteBookmark", { id: "pe-ep" }],
            ["scrobble", { id: "pe-ep" }],
        ] as const)
            expect((await rest("stranger", path, query)).error.code).toBe(70);
        expect(await progressOf("stranger")).toBeNull();
    });

    it("finishes an episode and ignores the late save that follows", async () => {
        await rest("a", "createBookmark", { id: "pe-ep", position: "3500000" });
        await rest("a", "deleteBookmark", { id: "pe-ep" });
        const finished = {
            currentTime: 3_600,
            duration: 3_600,
            isFinished: true,
        };
        expect(await progressOf("a")).toEqual(finished);
        await rest("a", "createBookmark", { id: "pe-ep", position: "3500000" });
        expect(await progressOf("a")).toEqual(finished);
        expect((await rest("a", "getBookmarks")).bookmarks.bookmark).toEqual(
            [],
        );
        expect(await prisma.play.count()).toBe(0);
    });

    it("decides again when the web player finishes during a save", async () => {
        await saveOnWeb("a", { currentTime: 3_400, duration: 3_600 });
        mockBeforeProgress = async () => {
            await saveOnWeb("a", {
                currentTime: 3_600,
                duration: 3_600,
                isFinished: true,
            });
        };
        const saved = await rest("a", "createBookmark", {
            id: "pe-ep",
            position: "3450000",
        });
        expect(saved.status).toBe("ok");
        expect(await progressOf("a")).toEqual({
            currentTime: 3_600,
            duration: 3_600,
            isFinished: true,
        });
    });
});
