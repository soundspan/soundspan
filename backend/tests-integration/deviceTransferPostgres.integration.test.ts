import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { config } from "../src/config";
import { generateToken } from "../src/middleware/auth";
import offline from "../src/routes/offline";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/utils/configValidator", () => ({
    resolveFfmpegBinaryPath: () => "fixture",
    inspectFfmpegVersion: jest.fn(),
}));
jest.mock("music-metadata", () => ({ parseFile: jest.fn() }), {
    virtual: true,
});

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && databaseName ? describe : describe.skip;

const audio = "local-audio-bytes";
const app = express();
app.use(express.json(), offline);
let token: string;

const authorized = (call: request.Test) =>
    call.set("Authorization", `Bearer ${token}`);
const prepare = (id: string) =>
    request(app).post(`/tracks/${id}/prepare`).send({ quality: "original" });
const readPart = (id: string, version: string) =>
    request(app)
        .get(`/tracks/${id}/parts/0`)
        .query({ quality: "original", version });

async function seedListener(): Promise<void> {
    const user = await prisma.user.create({
        data: { id: "alice", username: "alice" },
    });
    token = generateToken(user);
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Peer",
            direction: "CONSUMER",
            scopes: ["library:read"],
            createdById: user.id,
        },
    });
}

async function seedAlbums(): Promise<void> {
    await prisma.artist.create({
        data: { id: "artist", mbid: "artist", name: "Artist" },
    });
    for (const [id, location] of [
        ["album", "LIBRARY"],
        ["catalog", "CATALOG"],
    ] as const) {
        await prisma.album.create({
            data: {
                id,
                rgMbid: id,
                title: id,
                artistId: "artist",
                primaryType: "Album",
                location,
            },
        });
    }
}

async function seedTracks(): Promise<void> {
    const base = {
        albumId: "album",
        title: "Song",
        trackNo: 1,
        duration: 10,
        fileModified: new Date(0),
        fileSize: audio.length,
    };
    const filePath = (name: string) => ({ filePath: `${name}.flac` });
    await prisma.track.createMany({
        data: [
            { ...base, id: "local", ...filePath("local") },
            { ...base, id: "removed", removedAt: new Date(), ...filePath("r") },
            {
                ...base,
                id: "catalog",
                albumId: "catalog",
                ...filePath("catalog"),
            },
            {
                ...base,
                id: "federated",
                origin: "FEDERATED",
                peerId: "peer",
                remoteId: "remote",
            },
        ],
    });
}

suite("device transfers", () => {
    let admin: Client | undefined;
    let root: string;

    beforeAll(async () => {
        if (!url || !databaseName) throw new Error("Missing test database");
        admin = await createScaleDatabase(url, databaseName);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedListener();
        await seedAlbums();
        await seedTracks();
        root = await mkdtemp(join(tmpdir(), "soundspan-device-"));
        for (const name of ["local", "r", "catalog"]) {
            await writeFile(join(root, `${name}.flac`), audio);
        }
    });
    beforeEach(() => {
        jest.spyOn(config, "music", "get").mockReturnValue({
            musicPath: root,
            transcodeCachePath: join(root, "cache"),
            transcodeCacheMaxGb: 1,
        });
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it("saves a local track without recording a play", async () => {
        const prepared = await authorized(prepare("local"));
        expect(prepared.status).toBe(200);
        const part = await authorized(
            readPart("local", prepared.body.version),
        ).buffer(true);
        expect(part.status).toBe(200);
        expect(part.body.toString()).toBe(audio);
        expect(await prisma.play.count()).toBe(0);
        expect(await prisma.cachedTrack.count()).toBe(0);
    });

    it("checks authorization on every request", async () => {
        const { body } = await authorized(prepare("local"));
        const calls = [
            prepare("local"),
            readPart("local", body.version),
            readPart("local", body.version).query({ token }),
            request(app).post("/reconcile").send({ tracks: [] }),
        ];
        for (const call of calls) expect((await call).status).toBe(401);
        await prisma.user.update({
            where: { id: "alice" },
            data: { tokenVersion: { increment: 1 } },
        });
        const revoked = await authorized(readPart("local", body.version));
        expect(revoked.status).toBe(401);
        token = generateToken(
            await prisma.user.findUniqueOrThrow({ where: { id: "alice" } }),
        );
    });

    it.each(["federated", "removed", "catalog", "unknown"])(
        "answers 404 for a track that is %s",
        async (id) => {
            const { body } = await authorized(prepare("local"));
            expect((await authorized(prepare(id))).status).toBe(404);
            const part = await authorized(readPart(id, body.version));
            expect(part.status).toBe(404);
        },
    );

    it("reports which saved tracks the library still has", async () => {
        const { body } = await authorized(prepare("local"));
        const version = body.version as string;
        const response = await authorized(
            request(app)
                .post("/reconcile")
                .send({
                    tracks: ["local", "removed", "federated"].map(
                        (trackId) => ({
                            trackId,
                            version,
                            quality: "original",
                        }),
                    ),
                }),
        );
        const statuses = response.body.tracks.map(
            (track: { status: string }) => track.status,
        );
        expect(statuses).toEqual(["ok", "removed", "removed"]);
    });
});
