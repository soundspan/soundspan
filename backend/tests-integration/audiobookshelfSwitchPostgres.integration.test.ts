import fs from "fs";
import os from "os";
import path from "path";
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
jest.mock("../src/workers/queues", () => ({}));

import systemSettingsRoutes from "../src/routes/systemSettings";

const url = process.env.INTEGRATION_DATABASE_URL;
const database = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && database ? describe : describe.skip;

const envFolder = fs.mkdtempSync(path.join(os.tmpdir(), "soundspan-env-"));
const envFile = path.join(envFolder, ".env");
const savedEnvironment = { ...process.env };

/** The Audiobookshelf lines of the synchronized .env file. */
function environmentAccount() {
    return fs
        .readFileSync(envFile, "utf8")
        .split("\n")
        .filter((line) => line.startsWith("AUDIOBOOKSHELF_"));
}

async function post(settings: object) {
    const app = express();
    app.use(express.json());
    app.use("/", systemSettingsRoutes);
    await request(app).post("/").send(settings).expect(200);
}

const save = (audiobookshelfEnabled: boolean) =>
    post({ audiobookshelfEnabled });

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
        process.env.ENV_FILE_PATH = envFile;
        process.env.ENABLE_ENV_FILE_SYNC = "true";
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
        fs.writeFileSync(envFile, "");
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
        for (const name of ["ENV_FILE_PATH", "ENABLE_ENV_FILE_SYNC"])
            if (savedEnvironment[name] === undefined) delete process.env[name];
            else process.env[name] = savedEnvironment[name];
        fs.rmSync(envFolder, { recursive: true, force: true });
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

    it("keeps the switch, server, key and progress when a save leaves them out", async () => {
        await post({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs:13378",
            audiobookshelfApiKey: "abs-key",
        });
        const account = [
            "AUDIOBOOKSHELF_URL=http://abs:13378",
            "AUDIOBOOKSHELF_API_KEY=abs-key",
        ];
        expect(environmentAccount()).toEqual(account);
        const before = await prisma.systemSettings.findUniqueOrThrow({
            where: { id: "default" },
        });

        await post({ showVersion: true });

        await expect(
            prisma.systemSettings.findUniqueOrThrow({
                where: { id: "default" },
            }),
        ).resolves.toEqual({
            ...before,
            showVersion: true,
            updatedAt: expect.any(Date),
        });
        expect(before.audiobookshelfEnabled).toBe(true);
        expect(environmentAccount()).toEqual(account);
        await expect(booksWithProgress()).resolves.toEqual(["linked", "local"]);
    });

    it("removes the key from the .env file only when a save names it", async () => {
        await prisma.systemSettings.deleteMany();
        const account = [
            "AUDIOBOOKSHELF_URL=http://env-abs:13378",
            "AUDIOBOOKSHELF_API_KEY=env-key",
        ];
        fs.writeFileSync(envFile, account.join("\n"));

        await post({
            audiobookshelfEnabled: true,
            audiobookshelfProgressUserId: "admin",
        });
        expect(environmentAccount()).toEqual(account);

        await post({ audiobookshelfApiKey: "" });
        expect(environmentAccount()).toEqual(account.slice(0, 1));
    });
});
