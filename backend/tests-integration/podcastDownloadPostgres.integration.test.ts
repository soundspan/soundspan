import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { Client } from "pg";
import { config } from "../src/config";
import { prisma } from "../src/utils/db";
import {
    downloadInBackground,
    drainAutoCacheDownloadQueue,
    getCachedFilePath,
    isDownloading,
} from "../src/services/podcastDownload";
import { unsubscribeFromPodcast } from "../src/services/podcastListenerState";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const mediaUrl = "https://feed.invalid/ep.mp3";
const mockOpen = jest.fn();
let mockBeforeSave: (() => Promise<void>) | undefined;

jest.mock("../src/services/podcastMedia", () => ({
    ...jest.requireActual("../src/services/podcastMedia"),
    openEpisodeDownload: (...args: unknown[]) => mockOpen(...args),
}));

jest.mock("../src/utils/db", () => {
    const original =
        jest.requireActual<typeof import("../src/utils/db")>("../src/utils/db");
    const prisma = original.prisma.$extends({
        query: {
            podcastDownload: {
                async upsert({ args, query }) {
                    const before = mockBeforeSave;
                    mockBeforeSave = undefined;
                    await before?.();
                    return query(args);
                },
            },
        },
    });
    return { ...original, prisma };
});

function enclosure() {
    return {
        headers: { "content-length": "3" },
        data: Readable.from([Buffer.from("abc")]),
    };
}

async function seed(id: string) {
    await prisma.podcast.create({
        data: {
            id,
            title: "Show",
            feedUrl: `https://feed.invalid/${id}`,
            subscriptions: {
                create: { user: { create: { id, username: id } } },
            },
            episodes: {
                create: {
                    id,
                    guid: id,
                    title: "Episode",
                    audioUrl: mediaUrl,
                    fileSize: 3,
                    publishedAt: new Date("2026-01-31T00:00:00Z"),
                },
            },
        },
    });
}

async function complete(id: string) {
    expect(downloadInBackground(id, mediaUrl, id)).toBe(true);
    await drainAutoCacheDownloadQueue();
    expect(isDownloading(id)).toBe(false);
    expect(mockOpen).toHaveBeenCalledTimes(1);
    return prisma.podcastDownload.count({
        where: { userId: id, episodeId: id },
    });
}

suite("background podcast downloads", () => {
    let admin: Client | undefined;
    let directory: string | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        directory = await mkdtemp(join(tmpdir(), "soundspan-episode-"));
        jest.replaceProperty(
            config.music,
            "transcodeCachePath",
            join(directory, "transcodes"),
        );
    });
    beforeEach(() => {
        mockBeforeSave = undefined;
        mockOpen.mockReset().mockImplementation(enclosure);
    });
    afterAll(async () => {
        await drainAutoCacheDownloadQueue();
        jest.restoreAllMocks();
        if (directory) await rm(directory, { recursive: true, force: true });
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("keeps the complete file available to a subscribed listener", async () => {
        await seed("owner");
        expect(await complete("owner")).toBe(1);
        const path = await getCachedFilePath("owner");
        if (!path) throw new Error("No cached episode");
        expect(await readFile(path, "utf8")).toBe("abc");
    });

    it("does not restore a listener record after removal during transfer", async () => {
        await seed("left");
        let removed = false;
        mockOpen.mockImplementationOnce(async () => {
            removed = await unsubscribeFromPodcast("left", "left");
            return enclosure();
        });
        const records = await complete("left");
        expect(removed).toBe(true);
        expect(records).toBe(0);
        await expect(getCachedFilePath("left")).resolves.toBeNull();
    });

    it("rechecks access when unsubscribe commits between lookup and upsert", async () => {
        await seed("race");
        let removed = false;
        mockBeforeSave = async () => {
            removed = await unsubscribeFromPodcast("race", "race");
        };
        const records = await complete("race");
        expect(removed).toBe(true);
        expect(records).toBe(0);
    });
});
