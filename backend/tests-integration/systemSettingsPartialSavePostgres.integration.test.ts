import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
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

const savedEnvironment = { ...process.env };
const environment = [
    "LIDARR_ENABLED=true",
    "LIDARR_URL=http://env-lidarr:8686",
    "LIDARR_API_KEY=env-lidarr-key",
    "FANART_API_KEY=env-fanart-key",
    "OPENAI_API_KEY=env-openai-key",
    "AUDIOBOOKSHELF_URL=http://env-abs:13378",
    "AUDIOBOOKSHELF_API_KEY=env-abs-key",
    "MUSIC_PATH=/env-music",
];

suite("partial save of the system settings", () => {
    let admin: Client;
    let envFile: string;
    let lidarr: http.Server;
    let lidarrCalls: string[];

    /** The settings lines of the .env file. The writer adds the comments. */
    const readEnvironment = () =>
        fs
            .readFileSync(envFile, "utf8")
            .split("\n")
            .filter((line) => line && !line.startsWith("#"))
            .sort();
    const readSettings = () =>
        prisma.systemSettings.findUniqueOrThrow({ where: { id: "default" } });

    async function post(settings: object) {
        const app = express();
        app.use(express.json());
        app.use("/", systemSettingsRoutes);
        await request(app).post("/").send(settings).expect(200);
    }

    beforeAll(async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), "soundspan-env-"));
        envFile = path.join(folder, ".env");
        Object.assign(process.env, {
            ENV_FILE_PATH: envFile,
            ENABLE_ENV_FILE_SYNC: "true",
            SECRETS_DB_ONLY: "false",
        });
        lidarr = http.createServer((req, res) => {
            lidarrCalls.push(req.method!);
            req.resume();
            res.setHeader("Content-Type", "application/json");
            res.end(req.method === "GET" ? "[]" : "{}");
        });
        await new Promise<void>((done) =>
            lidarr.listen(0, "127.0.0.1", () => done()),
        );
        admin = await createScaleDatabase(url!, database!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.user.create({
            data: { id: "admin", username: "admin", passwordHash: "x" },
        });
    });

    beforeEach(async () => {
        lidarrCalls = [];
        fs.writeFileSync(envFile, environment.join("\n"));
        await prisma.systemSettings.deleteMany();
        await prisma.systemSettings.create({
            data: {
                id: "default",
                libraryDeletionEnabled: false,
                tidalEnabled: true,
                ytMusicEnabled: true,
                saveTidalPlays: true,
                savePlaysAdminId: "admin",
                soulseekUsername: "listener",
            },
        });
    });

    afterAll(async () => {
        process.env = savedEnvironment;
        fs.rmSync(path.dirname(envFile), { recursive: true, force: true });
        await new Promise((done) => lidarr.close(done));
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, database!);
    });

    it.each([
        [{}, {}],
        [{ showVersion: true }, {}],
        [{ libraryDeletionEnabled: true }, {}],
        [{ ytMusicEnabled: false }, {}],
        [{ downloadSource: "tidal", primaryFailureFallback: "none" }, {}],
        [{ lidarrEnabled: false }, { LIDARR_ENABLED: "false" }],
        [
            { lidarrUrl: "http://other:8686" },
            { LIDARR_URL: "http://other:8686" },
        ],
    ])(
        "a save of %j changes no other setting and no other .env entry",
        async (settings, changedEnvironment: Record<string, string>) => {
            const before = await readSettings();

            await post(settings);

            await expect(readSettings()).resolves.toEqual({
                ...before,
                ...settings,
                updatedAt: expect.any(Date),
            });
            expect(readEnvironment()).toEqual(
                environment
                    .map((line) => {
                        const [name] = line.split("=");
                        return name in changedEnvironment
                            ? `${name}=${changedEnvironment[name]}`
                            : line;
                    })
                    .sort(),
            );
        },
    );

    it("sets up the Lidarr webhook after a Lidarr change and after an empty save only", async () => {
        const { port } = lidarr.address() as AddressInfo;
        await post({
            lidarrEnabled: true,
            lidarrUrl: `http://127.0.0.1:${port}`,
            lidarrApiKey: "key",
        });
        expect(lidarrCalls).toEqual(["GET", "POST"]);

        await post({ showVersion: true });
        expect(lidarrCalls).toHaveLength(2);

        await post({});
        expect(lidarrCalls).toEqual(["GET", "POST", "GET", "POST"]);
    });
});
