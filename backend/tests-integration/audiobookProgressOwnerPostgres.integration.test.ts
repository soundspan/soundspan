import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import express, { type Request, type Response } from "express";
import { Client } from "pg";
import request from "supertest";
import { prisma } from "../src/utils/db";
import { encrypt } from "../src/utils/encryption";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// The request names its user. The role check is the real one.
jest.mock("../src/middleware/auth", () => {
    const signIn = (req: Request, _res: Response, next: () => void) => {
        const id = req.get("x-user")!;
        req.user = {
            id,
            username: id,
            role: id === "admin" ? "admin" : "user",
        };
        next();
    };
    return {
        ...jest.requireActual("../src/middleware/auth"),
        requireAuth: signIn,
        requireAuthOrToken: signIn,
    };
});
jest.mock("../src/middleware/rateLimiter", () => {
    const pass = (_req: Request, _res: Response, next: () => void) => next();
    return {
        apiLimiter: pass,
        coverArtLimiter: pass,
        streamingLimiter: pass,
    };
});
jest.mock("../src/utils/envWriter", () => ({
    ...jest.requireActual("../src/utils/envWriter"),
    writeEnvFile: jest.fn(),
}));
jest.mock("../src/workers/queues", () => ({}));

import audiobookRoutes from "../src/routes/audiobooks";
import onboardingRoutes from "../src/routes/onboarding";
import systemSettingsRoutes from "../src/routes/systemSettings";

const url = process.env.INTEGRATION_DATABASE_URL;
const database = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && database ? describe : describe.skip;
const BOOK = "book-1";
const OWNER_COLUMN = "audiobookshelfProgressUserId";
const migration = resolve(
    __dirname,
    "../prisma/migrations/20261231220000_add_audiobookshelf_progress_user/migration.sql",
);

interface RemoteWrite {
    method: string;
    path: string;
    key: string;
    body: unknown;
}

const app = express();
app.use(express.json());
app.use("/audiobooks", audiobookRoutes);
app.use("/settings", systemSettingsRoutes);
app.use("/onboarding", onboardingRoutes);

/** Record every request that can change something in Audiobookshelf. */
function startAudiobookshelf(writes: RemoteWrite[]): Promise<Server> {
    const stub = express();
    stub.use(express.json());
    stub.use((req, res) => {
        if (req.method !== "GET")
            writes.push({
                method: req.method,
                path: req.path,
                key: req.get("authorization") ?? "",
                body: req.body,
            });
        res.json({});
    });
    return new Promise((done) => {
        const server = createServer(stub).listen(0, "127.0.0.1", () =>
            done(server),
        );
    });
}

const write = (key: string, currentTime: number, duration: number) => ({
    method: "PATCH",
    path: `/api/me/progress/${BOOK}`,
    key: `Bearer ${key}`,
    body: { currentTime, duration, isFinished: false },
});

function saveSettings(body: object, user = "admin") {
    return request(app).post("/settings").set("x-user", user).send(body);
}

async function savePosition(user: string, currentTime: number) {
    const reply = await request(app)
        .post(`/audiobooks/${BOOK}/progress`)
        .set("x-user", user)
        .send({ currentTime, duration: 36_000, isFinished: false })
        .expect(200);
    expect(reply.body.success).toBe(true);
}

async function resetPosition(user: string) {
    const reply = await request(app)
        .delete(`/audiobooks/${BOOK}/progress`)
        .set("x-user", user)
        .expect(200);
    expect(reply.body.success).toBe(true);
}

async function positions() {
    const rows = await prisma.audiobookProgress.findMany({
        orderBy: { userId: "asc" },
        select: { userId: true, currentTime: true },
    });
    return Object.fromEntries(rows.map((r) => [r.userId, r.currentTime]));
}

async function savedOwner() {
    const reply = await request(app)
        .get("/settings")
        .set("x-user", "admin")
        .expect(200);
    return reply.body[OWNER_COLUMN];
}

suite("Audiobookshelf progress owner", () => {
    let admin: Client;
    let server: Server;
    const writes: RemoteWrite[] = [];

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, database!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        server = await startAudiobookshelf(writes);
        await prisma.audiobook.create({
            data: { id: BOOK, title: BOOK, audioUrl: BOOK },
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (server) await new Promise((done) => server.close(done));
        if (admin) await dropScaleDatabase(admin, database!);
    });

    beforeEach(async () => {
        await prisma.systemSettings.deleteMany();
        await prisma.user.deleteMany();
        await prisma.user.createMany({
            data: ["admin", "keyholder", "other"].map((id) => ({
                id,
                username: id,
                role: id === "admin" ? "admin" : "user",
            })),
        });
        await saveSettings({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
            audiobookshelfApiKey: "first-key",
        }).expect(200);
        writes.length = 0;
    });

    const nameOwner = (id: string | null) =>
        saveSettings({ [OWNER_COLUMN]: id }).expect(200);

    it("sends only the named user's position when two users share a book", async () => {
        await nameOwner("keyholder");

        await savePosition("keyholder", 32_400);
        await savePosition("other", 60);

        expect(writes).toEqual([write("first-key", 32_400, 36_000)]);
        await expect(positions()).resolves.toEqual({
            keyholder: 32_400,
            other: 60,
        });
    });

    it("resets only the named user's position in Audiobookshelf", async () => {
        await nameOwner("keyholder");
        await savePosition("keyholder", 32_400);
        await savePosition("other", 60);
        writes.length = 0;

        await resetPosition("other");
        expect(writes).toEqual([]);
        await expect(positions()).resolves.toEqual({ keyholder: 32_400 });

        await resetPosition("keyholder");
        expect(writes).toEqual([write("first-key", 0, 0)]);
        await expect(positions()).resolves.toEqual({});
    });

    it("sends nothing while nobody is named", async () => {
        await expect(savedOwner()).resolves.toBeNull();

        await savePosition("admin", 120);
        await savePosition("other", 60);
        await resetPosition("other");

        expect(writes).toEqual([]);
        await expect(positions()).resolves.toEqual({ admin: 120 });
    });

    it("stops sending when the named user is deleted or cleared", async () => {
        await nameOwner("keyholder");
        await prisma.user.delete({ where: { id: "keyholder" } });
        await expect(savedOwner()).resolves.toBeNull();
        await savePosition("other", 60);

        await nameOwner("other");
        await nameOwner(null);
        await savePosition("other", 90);
        await resetPosition("other");

        expect(writes).toEqual([]);
    });

    it.each([["nobody-has-this-id"], [""], [42]])(
        "refuses %p as the user and keeps the saved one",
        async (id) => {
            await nameOwner("keyholder");
            const reply = await saveSettings({
                [OWNER_COLUMN]: id,
                showVersion: true,
            });
            expect(reply.status).toBe(400);
            await expect(
                prisma.systemSettings.findFirst(),
            ).resolves.toMatchObject({
                [OWNER_COLUMN]: "keyholder",
                showVersion: false,
            });
        },
    );

    it("refuses a user whose deletion has started", async () => {
        await prisma.user.update({
            where: { id: "other" },
            data: { pendingDeletionAt: new Date() },
        });
        await saveSettings({ [OWNER_COLUMN]: "other" }).expect(400);
        await expect(savedOwner()).resolves.toBeNull();
    });

    it("lets only an administrator name the user", async () => {
        await saveSettings({ [OWNER_COLUMN]: "other" }, "other").expect(403);
        await expect(savedOwner()).resolves.toBeNull();
    });

    it("keeps the named user when other settings are saved", async () => {
        await nameOwner("keyholder");
        await saveSettings({
            audiobookshelfEnabled: true,
            audiobookshelfApiKey: "",
            showVersion: true,
        }).expect(200);
        await expect(savedOwner()).resolves.toBe("keyholder");
    });

    it("uses a new API key for the new owner without a restart", async () => {
        await nameOwner("keyholder");
        await savePosition("keyholder", 100);

        await saveSettings({
            audiobookshelfApiKey: "second-key",
            [OWNER_COLUMN]: "other",
        }).expect(200);
        await savePosition("other", 200);

        expect(writes).toEqual([
            write("first-key", 100, 36_000),
            write("second-key", 200, 36_000),
        ]);
    });

    it("names nobody after the setup wizard replaces the API key", async () => {
        await nameOwner("keyholder");
        const saved = await prisma.systemSettings.findFirstOrThrow();
        await request(app)
            .post("/onboarding/audiobookshelf")
            .set("x-user", "admin")
            .send({
                enabled: true,
                url: saved.audiobookshelfUrl,
                apiKey: "second-key",
            })
            .expect(200);

        await savePosition("keyholder", 100);

        expect(writes).toEqual([]);
        await expect(savedOwner()).resolves.toBeNull();
    });

    it("follows a change that another backend process saved", async () => {
        await nameOwner("keyholder");
        await savePosition("keyholder", 100);
        writes.length = 0;

        // A direct write does not reset the settings cache of this process.
        const change = (data: object) =>
            prisma.systemSettings.updateMany({ data });
        await change({
            [OWNER_COLUMN]: "other",
            audiobookshelfApiKey: encrypt("second-key"),
        });
        await savePosition("keyholder", 150);
        await savePosition("other", 200);
        await change({ [OWNER_COLUMN]: null });
        await savePosition("other", 250);

        expect(writes).toEqual([write("second-key", 200, 36_000)]);
    });

    describe("migration", () => {
        async function migrate(users: string[], enabled: boolean | null) {
            const client = new Client({
                connectionString: process.env.DATABASE_URL,
            });
            await prisma.systemSettings.deleteMany();
            await prisma.user.deleteMany();
            await prisma.user.createMany({
                data: users.map((id) => ({ id, username: id })),
            });
            if (enabled !== null)
                await prisma.systemSettings.create({
                    data: { audiobookshelfEnabled: enabled },
                });
            await client.connect();
            try {
                await client.query(
                    `ALTER TABLE "SystemSettings" DROP COLUMN "${OWNER_COLUMN}"`,
                );
                await client.query(readFileSync(migration, "utf8"));
                const { rows } = await client.query(
                    `SELECT "${OWNER_COLUMN}" AS owner FROM "SystemSettings"`,
                );
                return rows.map((row) => row.owner);
            } finally {
                await client.end();
            }
        }

        it.each([
            ["zero users", [], true, [null]],
            ["one user", ["solo"], true, ["solo"]],
            ["two users", ["first", "second"], true, [null]],
            ["one user with Audiobookshelf off", ["solo"], false, [null]],
            ["one user without a settings row", ["solo"], null, []],
        ] as const)("handles %s", async (_name, users, enabled, expected) => {
            await expect(migrate([...users], enabled)).resolves.toEqual(
                expected,
            );
        });
    });
});
