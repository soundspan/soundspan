import express from "express";
import type { Client } from "pg";
import request from "supertest";
import subsonicRoutes from "../src/routes/subsonic";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => {
        const id = req.get("x-test-user") ?? "listener";
        req.user = { id, username: id, role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/workers/queues", () => ({}));
jest.mock("../src/utils/redis", () => ({ redisClient: {} }));
jest.mock("../src/services/audioStreaming", () => ({}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use("/rest", subsonicRoutes);

/** Two songs each. The discover album and the removed song stay hidden. */
const ALBUMS = ["old", "twice", "tie-a", "tie-b", "unliked", "gone", "found"];
const LIKES: Array<[userId: string, trackId: string, day: number]> = [
    ["listener", "old-1", 2],
    ["listener", "twice-1", 1],
    ["listener", "twice-2", 5],
    ["listener", "tie-b-1", 4],
    ["listener", "tie-a-1", 4],
    ["listener", "gone-1", 6],
    ["listener", "found-1", 7],
    ["neighbor", "unliked-1", 8],
];
const STARRED_ORDER = ["al-twice", "al-tie-a", "al-tie-b", "al-old"];

async function seedCatalog(): Promise<void> {
    await prisma.user.createMany({
        data: ["listener", "neighbor"].map((id) => ({ id, username: id })),
    });
    await prisma.artist.create({
        data: { id: "artist", mbid: "artist-mbid", name: "Artist" },
    });
    await prisma.album.createMany({
        data: ALBUMS.map((id) => ({
            id,
            rgMbid: `${id}-mbid`,
            artistId: "artist",
            title: id,
            primaryType: "Album",
            location: id === "found" ? "DISCOVER" : "LIBRARY",
        })),
    });
    await prisma.track.createMany({
        data: ALBUMS.flatMap((albumId) =>
            [1, 2].map((trackNo) => ({
                id: `${albumId}-${trackNo}`,
                albumId,
                title: `${albumId}-${trackNo}`,
                trackNo,
                duration: 100,
                fileModified: new Date("2026-08-25T00:00:00.000Z"),
                fileSize: 1_000,
                removedAt:
                    albumId === "gone" && trackNo === 1 ? new Date() : null,
            })),
        ),
    });
    await prisma.likedTrack.createMany({
        data: LIKES.map(([userId, trackId, day]) => ({
            userId,
            trackId,
            likedAt: new Date(Date.UTC(2026, 0, day)),
        })),
    });
}

type AlbumEntry = { id: string; starred?: string };

async function callRest(
    method: string,
    query: Record<string, unknown> = {},
    user = "listener",
) {
    const response = await request(app)
        .get(`/rest/${method}`)
        .set("x-test-user", user)
        .query({ f: "json", ...query })
        .expect(200);
    const body = response.body["subsonic-response"];
    expect(body.status).toBe("ok");
    return body;
}

describeWithPostgres("Subsonic starred album list", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await seedCatalog();
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each([
        ["getAlbumList", "albumList"],
        ["getAlbumList2", "albumList2"],
    ])(
        "returns from %s the albums of getStarred2, latest star first",
        async (method, key) => {
            const list = await callRest(method, { type: "starred" });
            const albums: AlbumEntry[] = list[key].album;

            expect(albums.map((album) => album.id)).toEqual(STARRED_ORDER);
            const { starred2 } = await callRest("getStarred2");
            expect(albums).toHaveLength(starred2.album.length);
            expect(albums).toEqual(expect.arrayContaining(starred2.album));
        },
    );

    it("pages with size and offset", async () => {
        const page = async (size: number, offset: number) => {
            const { albumList2 } = await callRest("getAlbumList2", {
                type: "starred",
                size,
                offset,
            });
            return albumList2.album.map((album: AlbumEntry) => album.id);
        };

        expect(await page(2, 0)).toEqual(STARRED_ORDER.slice(0, 2));
        expect(await page(2, 2)).toEqual(STARRED_ORDER.slice(2));
        expect(await page(2, 4)).toEqual([]);
    });

    it("returns only the stars of the requesting user", async () => {
        const { albumList2 } = await callRest(
            "getAlbumList2",
            { type: "starred" },
            "neighbor",
        );

        expect(albumList2.album).toEqual([
            expect.objectContaining({ id: "al-unliked" }),
        ]);
    });
});
