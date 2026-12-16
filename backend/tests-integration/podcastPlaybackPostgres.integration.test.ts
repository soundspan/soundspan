import express from "express";
import request from "supertest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import podcasts from "../src/routes/podcasts";
import { getCachedFilePath } from "../src/services/podcastDownload";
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
const cached = jest.mocked(getCachedFilePath);
const app = express();
app.use(
    "/podcasts/:listener",
    (req, _res, next) => {
        Object.assign(req, { user: { id: req.params.listener } });
        next();
    },
    podcasts,
);

function fetchEpisode(listener: string, podcast: string, endpoint: string) {
    return request(app).get(
        `/podcasts/${listener}/${podcast}/episodes/ep/${endpoint}`,
    );
}

async function saveShow() {
    await prisma.user.createMany({
        data: [
            { id: "a", username: "a" },
            { id: "b", username: "b" },
        ],
    });
    await prisma.podcast.create({
        data: {
            id: "show",
            title: "Show",
            feedUrl: "https://feed.invalid/show",
            subscriptions: { create: { userId: "a" } },
            episodes: {
                create: {
                    id: "ep",
                    guid: "episode-guid",
                    title: "Episode",
                    audioUrl: "https://feed.invalid/episode.mp3",
                    duration: 5,
                    publishedAt: new Date("2026-01-31T00:00:00Z"),
                },
            },
        },
    });
    await prisma.podcast.create({
        data: {
            id: "another",
            title: "Another",
            feedUrl: "https://feed.invalid/another",
            subscriptions: { create: { userId: "b" } },
        },
    });
}

suite("listener-scoped podcast media", () => {
    let admin: Client | undefined;
    let directory: string | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await saveShow();
        directory = await mkdtemp(join(tmpdir(), "podcast-playback-"));
        const path = join(directory, "episode.mp3");
        await writeFile(path, "0123456789");
        cached.mockResolvedValue(path);
    });
    afterAll(async () => {
        if (directory) await rm(directory, { recursive: true, force: true });
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });
    beforeEach(() => {
        cached.mockClear();
    });

    it.each(["stream", "cache-status"])(
        "checks the listener before the %s cache lookup",
        async (endpoint) => {
            const result = await fetchEpisode("b", "show", endpoint);
            expect(result.status).toBe(404);
            expect(result.body).toEqual({ error: "Episode not found" });
            expect(cached).not.toHaveBeenCalled();
        },
    );

    it.each(["stream", "cache-status"])(
        "requires a matching podcast for %s",
        async (endpoint) => {
            const result = await fetchEpisode("b", "another", endpoint);
            expect(result.status).toBe(404);
            expect(cached).not.toHaveBeenCalled();
        },
    );

    it("preserves range playback for the subscriber", async () => {
        const result = await fetchEpisode("a", "show", "stream")
            .set("Range", "bytes=1-3")
            .buffer(true);
        expect(result.status).toBe(206);
        expect(result.headers["content-range"]).toBe("bytes 1-3/10");
        expect(result.headers["cache-control"]).toBe("private, no-store");
        expect(result.headers["content-length"]).toBe("3");
        expect(result.body).toEqual(Buffer.from("123"));
        expect(cached).toHaveBeenCalledWith("ep");
    });

    it("checks the subscription again after a cache hit", async () => {
        const data = { userId: "b", podcastId: "show" };
        await prisma.podcastSubscription.create({ data });
        try {
            const hit = await fetchEpisode("b", "show", "cache-status");
            expect(hit.status).toBe(200);
            expect(hit.body.cached).toBe(true);
            expect(hit.headers["cache-control"]).toBe("private, no-store");
        } finally {
            await prisma.podcastSubscription.delete({
                where: { userId_podcastId: data },
            });
        }
        expect((await fetchEpisode("b", "show", "stream")).status).toBe(404);
        expect(cached).toHaveBeenCalledTimes(1);
    });
});
