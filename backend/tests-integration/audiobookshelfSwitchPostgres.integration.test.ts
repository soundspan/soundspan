import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => {
    const signedIn = (
        req: { user?: unknown },
        _res: unknown,
        next: () => void,
    ) => {
        req.user = { id: "admin", role: "admin" };
        next();
    };
    return { requireAuth: signedIn, requireAdmin: signedIn };
});
jest.mock("../src/utils/envWriter", () => ({
    ...jest.requireActual("../src/utils/envWriter"),
    writeEnvFile: jest.fn(),
}));
jest.mock("../src/workers/queues", () => ({}));

import systemSettingsRoutes from "../src/routes/systemSettings";

const url = process.env.INTEGRATION_DATABASE_URL;
const database = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && database ? describe : describe.skip;

async function save(audiobookshelfEnabled: boolean) {
    const app = express();
    app.use(express.json());
    app.use("/", systemSettingsRoutes);
    await request(app).post("/").send({ audiobookshelfEnabled }).expect(200);
}

async function booksWithProgress() {
    const rows = await prisma.audiobookProgress.findMany({
        orderBy: { audiobookshelfId: "asc" },
        select: { audiobookshelfId: true },
    });
    return rows.map((row) => row.audiobookshelfId);
}

suite("Audiobookshelf switch and audiobook progress", () => {
    let admin: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, database!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.user.create({
            data: { id: "admin", username: "admin", passwordHash: "x" },
        });
        await prisma.federationPeer.create({
            data: {
                id: "peer",
                name: "peer",
                direction: "CONSUMER",
                createdById: "admin",
            },
        });
        for (const [id, peerId] of [
            ["local", null],
            ["linked", "peer"],
        ] as const)
            await prisma.audiobook.create({
                data: {
                    id,
                    title: id,
                    audioUrl: id,
                    peerId,
                    remoteId: peerId && id,
                },
            });
    });

    beforeEach(async () => {
        await prisma.audiobookProgress.deleteMany();
        await prisma.audiobookProgress.createMany({
            data: ["local", "linked"].map((audiobookshelfId) => ({
                userId: "admin",
                audiobookshelfId,
                title: audiobookshelfId,
                currentTime: 120,
            })),
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, database!);
    });

    it("keeps all progress when a save leaves Audiobookshelf off", async () => {
        await prisma.systemSettings.deleteMany();

        await save(false);
        await save(false);

        await expect(booksWithProgress()).resolves.toEqual(["linked", "local"]);
    });

    it("clears only the progress in local audiobooks when it is turned off", async () => {
        await save(true);
        await expect(booksWithProgress()).resolves.toEqual(["linked", "local"]);

        await save(false);

        await expect(booksWithProgress()).resolves.toEqual(["linked"]);
    });
});
