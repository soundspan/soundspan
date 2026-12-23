import express from "express";
import type { Client } from "pg";
import request from "supertest";
import { config } from "../src/config";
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
}));
jest.mock("../src/middleware/rateLimiter", () => ({
    playbackStateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/services/socialPresenceEvents", () => ({
    publishSocialPresenceUpdate: jest.fn(),
}));
import playbackState from "../src/routes/playbackState";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;

const HOUR_MS = 60 * 60 * 1000;
const app = express();
app.use(express.json());
app.use(
    "/as/:listener",
    (req, _res, next) => {
        Object.assign(req, { user: { id: req.params.listener } });
        next();
    },
    playbackState,
);

const queueOf = (...ids: string[]) =>
    ids.map((id) => ({
        itemType: "track",
        id,
        title: `Saved ${id}`,
        duration: 200,
        artist: { id: "artist", name: "Artist" },
        album: { id: "album", title: "Album", coverArt: null },
    }));

function continueFrom(listener: string, deviceId: string) {
    return request(app)
        .get(`/as/${listener}/continue`)
        .set("X-Playback-Device-Id", deviceId);
}

function save(
    listener: string,
    deviceId: string,
    body: Record<string, unknown>,
) {
    return request(app)
        .post(`/as/${listener}`)
        .set("X-Playback-Device-Id", deviceId)
        .send({
            playbackType: "track",
            trackId: "local-1",
            queue: queueOf("local-1", "local-2"),
            currentIndex: 0,
            currentTime: 30,
            ...body,
        });
}

function storeSnapshot(
    userId: string,
    deviceId: string,
    trackId: string,
    ageMs: number,
) {
    return prisma.playbackState.create({
        data: {
            userId,
            deviceId,
            playbackType: "track",
            trackId,
            queue: queueOf(trackId),
            currentTime: 30,
            lastPlayedAt: new Date(Date.now() - ageMs),
        },
    });
}

const currentTrackId = (body: {
    snapshot: { currentIndex: number; items: { track: { id: string } }[] };
}) => body.snapshot.items[body.snapshot.currentIndex].track.id;

async function seedPeer() {
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Friend",
            direction: "CONSUMER",
            scopes: ["library:read"],
            outboundStatus: "OFFLINE",
            createdById: "listener",
        },
    });
}

async function seedCatalog() {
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
            albumLoudnessLufs: -10,
        },
    });
    const base = {
        albumId: "album",
        trackNo: 1,
        duration: 200,
        fileModified: new Date(),
        fileSize: 1,
    };
    await prisma.track.createMany({
        data: [
            { ...base, id: "local-1", title: "One", filePath: "one.flac" },
            { ...base, id: "local-2", title: "Two", filePath: "two.flac" },
            {
                ...base,
                id: "removed",
                title: "Removed",
                filePath: "removed.flac",
                removedAt: new Date(),
            },
            {
                ...base,
                id: "peer-1",
                title: "Remote",
                origin: "FEDERATED",
                peerId: "peer",
                remoteId: "remote-1",
            },
        ],
    });
}

function testSelection() {
    it("isolates the caller's device and other accounts", async () => {
        await storeSnapshot("listener", "phone", "local-2", 0);
        await storeSnapshot("other", "desktop", "local-2", 0);
        await expect(continueFrom("listener", "phone")).resolves.toMatchObject({
            body: { status: "none" },
        });
        await storeSnapshot("listener", "desktop", "local-1", HOUR_MS);
        const { body } = await continueFrom("listener", "phone");
        expect(body.status).toBe("available");
        expect(currentTrackId(body)).toBe("local-1");
        expect(JSON.stringify(body)).not.toContain("desktop");
    });

    it("orders by last playback, not by the last write", async () => {
        await storeSnapshot("listener", "desktop", "local-1", HOUR_MS);
        await storeSnapshot("listener", "tablet", "local-2", 2 * HOUR_MS);
        // Closing the page moves updatedAt long after the playback ended.
        await save("listener", "tablet", {
            trackId: "local-2",
            queue: queueOf("local-2"),
            isPlaying: false,
            lastHeardAgoSeconds: 7200,
        }).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(currentTrackId(body)).toBe("local-1");
    });

    it("offers nothing older than 24 hours", async () => {
        await storeSnapshot("listener", "desktop", "local-1", 25 * HOUR_MS);
        const { body } = await continueFrom("listener", "phone");
        expect(body).toEqual({ status: "stale" });
    });

    it("ignores legacy rows, their copies and shared device ids", async () => {
        await storeSnapshot("listener", "legacy", "local-1", 0);
        await storeSnapshot("listener", "legacy-3", "local-1", 0);
        await storeSnapshot("listener", "server", "local-1", 0);
        await storeSnapshot("listener", "unknown-device", "local-1", 0);
        await prisma.playbackState.update({
            where: {
                userId_deviceId: { userId: "listener", deviceId: "legacy" },
            },
            data: { isPlaying: true },
        });
        await request(app)
            .get("/as/listener")
            .set("X-Playback-Device-Id", "tablet")
            .expect(200);
        // The copy claims to be playing. An idle tab then saves it as paused.
        await save("listener", "tablet", { isPlaying: false }).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(body).toEqual({ status: "none" });
    });
}

function testConcurrentSaves() {
    it("never replaces a personal save with the legacy copy", async () => {
        await storeSnapshot("listener", "legacy", "local-2", 0);
        const devices = Array.from({ length: 12 }, (_, i) => `race-${i}`);
        await Promise.all(
            devices.flatMap((device) => [
                request(app)
                    .get("/as/listener")
                    .set("X-Playback-Device-Id", device)
                    .expect(200),
                save("listener", device, {
                    isPlaying: true,
                    lastHeardAgoSeconds: 0,
                }).expect(200),
            ]),
        );
        const rows = await prisma.playbackState.findMany({
            where: { deviceId: { in: devices } },
            select: { trackId: true },
        });
        expect(rows).toEqual(devices.map(() => ({ trackId: "local-1" })));
    });

    it("never offers an idle tab's queue while two tabs share a device", async () => {
        const playing = { isPlaying: true, lastHeardAgoSeconds: 0 };
        const idle = {
            isPlaying: false,
            trackId: "local-2",
            queue: queueOf("local-2"),
        };
        for (let round = 0; round < 10; round += 1) {
            await Promise.all([
                save("listener", "desktop", playing).expect(200),
                save("listener", "desktop", idle).expect(200),
            ]);
            const { body } = await continueFrom("listener", "phone");
            if (body.status === "none") continue;
            expect(currentTrackId(body)).toBe("local-1");
        }
        await save("listener", "desktop", playing).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(currentTrackId(body)).toBe("local-1");
    });

    it("does not offer a queue with episodes outside the saved part", async () => {
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
            mixedQueue: true,
        }).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(body).toEqual({ status: "unsupported" });
    });
}

function testSavedQueue() {
    it("offers a paused queue with its shuffle order and leaves the source row alone", async () => {
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
        }).expect(200);
        await save("listener", "desktop", {
            isPlaying: false,
            lastHeardAgoSeconds: 1,
            isShuffle: true,
            shuffleOrder: [1, 0],
            currentTime: 87.5,
        }).expect(200);
        const source = await prisma.playbackState.findFirstOrThrow({
            where: { deviceId: "desktop" },
        });
        const { body } = await continueFrom("listener", "phone");
        expect(body.snapshot).toMatchObject({
            currentIndex: 0,
            currentTime: 87.5,
            isShuffle: true,
            shuffleOrder: [1, 0],
        });
        await expect(prisma.playbackState.findMany()).resolves.toEqual([
            source,
        ]);
    });

    it("withdraws a queue once a group owns it", async () => {
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
        }).expect(200);
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
            listenTogether: true,
        }).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(body).toEqual({ status: "none" });
    });

    it("offers peer entries only while the peer can stream", async () => {
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
            queue: queueOf("local-1", "peer-1"),
        }).expect(200);
        const offered = async () => {
            const { body } = await continueFrom("listener", "phone");
            const { availability, track } = body.snapshot.items[1];
            return [availability, track.peer.online];
        };
        const update = (data: object) =>
            prisma.federationPeer.update({ where: { id: "peer" }, data });
        const paired = {
            outboundStatus: "ACTIVE",
            baseUrl: "https://peer.example",
            outboundToken: "test-token",
        };
        const { federation } = config.features;
        try {
            config.features.federation = true;
            await update(paired);
            expect(await offered()).toEqual(["available", true]);
            await update({ outboundToken: null });
            expect(await offered()).toEqual(["peer_offline", false]);
            await update(paired);
            config.features.federation = false;
            expect(await offered()).toEqual(["peer_offline", false]);
        } finally {
            config.features.federation = federation;
            await update({
                outboundStatus: "OFFLINE",
                baseUrl: null,
                outboundToken: null,
            });
        }
    });

    it("resolves entries under the receiving account", async () => {
        const provider = { title: "Provider", duration: 200 };
        await save("listener", "desktop", {
            isPlaying: true,
            lastHeardAgoSeconds: 0,
            queue: [
                ...queueOf("local-1", "removed", "peer-1"),
                {
                    ...provider,
                    id: "tidal:7",
                    streamSource: "tidal",
                    tidalTrackId: 7,
                },
                {
                    ...provider,
                    id: "yt:video",
                    streamSource: "youtube",
                    youtubeVideoId: "video",
                },
            ],
        }).expect(200);
        const { body } = await continueFrom("listener", "phone");
        expect(
            body.snapshot.items.map(
                (item: { availability: string }) => item.availability,
            ),
        ).toEqual([
            "available",
            "removed",
            "peer_offline",
            "provider_unavailable",
            "provider_unavailable",
        ]);
        expect(body.snapshot.items[0].track.album.albumLoudnessLufs).toBe(-10);
        expect(body.snapshot.items[2].track.peer).toEqual({
            id: "peer",
            name: "Friend",
            online: false,
        });
    });
}

describeWithPostgres("continue playback on PostgreSQL", () => {
    let admin: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await prisma.user.createMany({
            data: ["listener", "other"].map((id) => ({ id, username: id })),
        });
        await seedPeer();
        await seedCatalog();
    });

    beforeEach(async () => {
        await prisma.playbackState.deleteMany();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    testSelection();
    testSavedQueue();
    testConcurrentSaves();
});
