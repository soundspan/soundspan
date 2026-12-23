import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => ({
    requireAuth: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
    requireAdmin: (_req: express.Request, res: express.Response) =>
        res.sendStatus(403),
}));
jest.mock("../src/services/staleJobCleanup", () => ({
    staleJobCleanupService: {},
}));
jest.mock("../src/services/tidalStreaming", () => ({
    tidalStreamingService: { clearUserQualityCache: jest.fn() },
}));
jest.mock("../src/utils/logger", () => ({
    logger: { child: () => ({ info: jest.fn(), error: jest.fn() }) },
}));
import settings from "../src/routes/settings";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use(express.json());
app.use(
    "/settings/:listener",
    (req, _res, next) => {
        Object.assign(req, { user: { id: req.params.listener } });
        next();
    },
    settings,
);

async function seed(id: string) {
    await prisma.user.create({ data: { id, username: id } });
}

function testSettingsStorage() {
    it("serves concurrent first reads without overwriting the winning insert", async () => {
        await seed("concurrent");
        const replies = await Promise.all(
            Array.from({ length: 6 }, () =>
                request(app).get("/settings/concurrent"),
            ),
        );
        for (const reply of replies) {
            expect(reply.status).toBe(200);
            expect(reply.body).toMatchObject({
                userId: "concurrent",
                playbackQuality: "medium",
                loudnessMode: "auto",
                showTidalExplore: true,
            });
            expect(reply.body).not.toHaveProperty("ytMusicOAuthJson");
            expect(reply.body).not.toHaveProperty("tidalOAuthJson");
        }
        expect(
            await prisma.userSettings.count({
                where: { userId: "concurrent" },
            }),
        ).toBe(1);
    });
    it("omits private fields from both responses and leaves both stored values alone", async () => {
        const userId = "connected";
        await seed(userId);
        const markers = {
            tidalOAuthJson: "synthetic-private-one",
            ytMusicOAuthJson: "synthetic-private-two",
        };
        await prisma.userSettings.create({ data: { userId, ...markers } });
        const read = await request(app).get("/settings/connected");
        const updated = await request(app).post("/settings/connected").send({
            displayName: "Updated",
            shareOnlinePresence: true,
            tidalOAuthJson: null,
            ytMusicOAuthJson: "ignored",
        });
        for (const reply of [read, updated]) {
            expect(reply.status).toBe(200);
            expect(reply.body).not.toHaveProperty("ytMusicOAuthJson");
            expect(reply.body).not.toHaveProperty("tidalOAuthJson");
        }
        expect(updated.body).toMatchObject({
            displayName: "Updated",
            shareOnlinePresence: true,
        });
        const row = await prisma.userSettings.findUniqueOrThrow({
            where: { userId },
        });
        expect(row.tidalOAuthJson === markers.tidalOAuthJson).toBe(true);
        expect(row.ytMusicOAuthJson === markers.ytMusicOAuthJson).toBe(true);
    });
    it("never returns saved artist or genre choices", async () => {
        const userId = "tasteful";
        await prisma.user.create({
            data: {
                id: userId,
                username: userId,
                tasteProfile: { create: { status: "COMPLETED" } },
                genrePreferences: {
                    create: { genre: "secret-dub", label: "x", position: 0 },
                },
                artistPreferences: {
                    create: { artistName: "secret-artist", position: 0 },
                },
            },
        });
        const read = await request(app).get(`/settings/${userId}`);
        const updated = await request(app)
            .post(`/settings/${userId}`)
            .send({ shareListeningStatus: true });
        for (const reply of [read, updated]) {
            expect(reply.status).toBe(200);
            expect(reply.text).not.toMatch(/secret-|COMPLETED|Preferences/);
        }
    });
    it("rolls back a preference write when the returned settings cannot be confirmed", async () => {
        const userId = "invalid";
        await seed(userId);
        await prisma.userSettings.create({
            data: { userId, playbackQuality: "not-a-quality" },
        });
        const result = await request(app)
            .post("/settings/invalid")
            .send({ displayName: "Name", shareListeningStatus: true });
        expect(result.status).toBe(500);
        const stored = await prisma.user.findUniqueOrThrow({
            where: { id: userId },
            select: {
                displayName: true,
                settings: { select: { shareListeningStatus: true } },
            },
        });
        expect(stored.displayName).toBeNull();
        expect(stored.settings?.shareListeningStatus).toBe(false);
    });
}

describeWithPostgres("Listener settings", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });
    describe("storage", testSettingsStorage);
});
