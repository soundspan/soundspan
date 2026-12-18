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
});
