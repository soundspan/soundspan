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
        const id = req.get("x-test-user");
        if (!id) throw new Error("Missing x-test-user");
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
jest.mock("../src/services/imageProxy", () => ({
    fetchExternalImage: async () => ({
        ok: true,
        buffer: Buffer.from("cover-bytes"),
        contentType: "image/png",
    }),
}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use(
    "/rest",
    express.urlencoded({ extended: false, limit: "1mb" }),
    subsonicRoutes,
);

describeWithPostgres("Subsonic playlist row ownership", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.createMany({
            data: ["owner", "other"].map((id) => ({ id, username: id })),
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it.each(["createPlaylist", "updatePlaylist"])(
        "restricts %s on an existing playlist to its owner",
        async (method) => {
            const { id } = await prisma.playlist.create({
                data: { userId: "owner", name: "Original" },
            });
            const query = {
                f: "json",
                playlistId: `pl-${id}`,
                name: "Renamed",
            };
            const foreign = await request(app)
                .get(`/rest/${method}`)
                .set("x-test-user", "other")
                .query(query)
                .expect(200);
            expect(foreign.body["subsonic-response"]).toMatchObject({
                status: "failed",
                error: { code: 50 },
            });
            expect(
                await prisma.playlist.findUniqueOrThrow({ where: { id } }),
            ).toMatchObject({ name: "Original" });

            const owner = await request(app)
                .get(`/rest/${method}`)
                .set("x-test-user", "owner")
                .query(query)
                .expect(200);
            expect(owner.body["subsonic-response"].status).toBe("ok");
            expect(
                await prisma.playlist.findUniqueOrThrow({ where: { id } }),
            ).toMatchObject({ name: "Renamed" });
        },
    );

    it("restricts deletePlaylist to the owner", async () => {
        const { id } = await prisma.playlist.create({
            data: { userId: "owner", name: "Original" },
        });
        const query = { f: "json", id: `pl-${id}` };
        const foreign = await request(app)
            .get("/rest/deletePlaylist")
            .set("x-test-user", "other")
            .query(query)
            .expect(200);
        expect(foreign.body["subsonic-response"]).toMatchObject({
            status: "failed",
            error: { code: 50 },
        });
        expect(
            await prisma.playlist.findUnique({ where: { id } }),
        ).not.toBeNull();

        const owner = await request(app)
            .get("/rest/deletePlaylist")
            .set("x-test-user", "owner")
            .query(query)
            .expect(200);
        expect(owner.body["subsonic-response"].status).toBe("ok");
        expect(await prisma.playlist.findUnique({ where: { id } })).toBeNull();
    });

    async function callAs(
        user: string,
        method: string,
        query: Record<string, unknown> = {},
    ) {
        const response = await request(app)
            .get(`/rest/${method}`)
            .set("x-test-user", user)
            .query({ f: "json", ...query })
            .expect(200);
        return response.body["subsonic-response"];
    }

    it("lets everyone read a public playlist and names its real owner", async () => {
        const { id } = await prisma.playlist.create({
            data: { userId: "owner", name: "Shared", isPublic: true },
        });

        for (const user of ["owner", "other"]) {
            const { playlists } = await callAs(user, "getPlaylists");
            expect(playlists.playlist).toContainEqual(
                expect.objectContaining({ id: `pl-${id}`, owner: "owner" }),
            );
            const opened = await callAs(user, "getPlaylist", {
                id: `pl-${id}`,
            });
            expect(opened).toMatchObject({
                status: "ok",
                playlist: { name: "Shared", owner: "owner", public: true },
            });
        }
    });

    it.each([
        ["createPlaylist", "playlistId", { name: "Renamed" }],
        ["updatePlaylist", "playlistId", { name: "Renamed" }],
        ["deletePlaylist", "id", {}],
    ])(
        "keeps %s on a public playlist for its owner",
        async (method, idKey, query) => {
            const { id } = await prisma.playlist.create({
                data: { userId: "owner", name: "Shared", isPublic: true },
            });

            expect(
                await callAs("other", method, {
                    ...query,
                    [idKey]: `pl-${id}`,
                }),
            ).toMatchObject({ status: "failed", error: { code: 50 } });
            expect(
                await prisma.playlist.findUniqueOrThrow({ where: { id } }),
            ).toMatchObject({ name: "Shared" });
        },
    );

    it("hides a private playlist from other users", async () => {
        const { id } = await prisma.playlist.create({
            data: { userId: "owner", name: "Private" },
        });

        const { playlists } = await callAs("other", "getPlaylists");
        expect(
            playlists.playlist.map((entry: { id: string }) => entry.id),
        ).not.toContain(`pl-${id}`);
        expect(
            await callAs("other", "getPlaylist", { id: `pl-${id}` }),
        ).toMatchObject({ status: "failed", error: { code: 70 } });
    });

    it("serves the cover of a public playlist only while it is public", async () => {
        await prisma.artist.create({
            data: { id: "artist", mbid: "artist-mbid", name: "Artist" },
        });
        await prisma.album.create({
            data: {
                id: "album",
                rgMbid: "album-mbid",
                artistId: "artist",
                title: "Album",
                primaryType: "Album",
                coverUrl: "https://covers.example.test/album.png",
            },
        });
        await prisma.track.create({
            data: {
                id: "song",
                albumId: "album",
                title: "Song",
                trackNo: 1,
                duration: 100,
                fileModified: new Date("2026-08-25T00:00:00.000Z"),
                fileSize: 1_000,
            },
        });
        const { id } = await prisma.playlist.create({
            data: {
                userId: "owner",
                name: "Shared",
                isPublic: true,
                items: { create: { trackId: "song", sort: 0 } },
            },
        });
        const requestCover = (coverId: string) =>
            request(app)
                .get("/rest/getCoverArt")
                .set("x-test-user", "other")
                .query({ f: "json", id: coverId })
                .expect(200);

        for (const coverId of [`pl-${id}`, id]) {
            const cover = await requestCover(coverId);
            expect(cover.headers["content-type"]).toBe("image/png");
        }

        await prisma.playlist.update({
            where: { id },
            data: { isPublic: false },
        });
        for (const coverId of [`pl-${id}`, id]) {
            const cover = await requestCover(coverId);
            expect(cover.body["subsonic-response"]).toMatchObject({
                status: "failed",
                error: { code: 70 },
            });
        }
    });
});
