import type { Client } from "pg";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";
import {
    clearTasteLibrary,
    seedTasteArtist as seedArtist,
} from "./listenerTasteLibrary";

const mockChart = jest.fn();
const mockDeezer = jest.fn();
jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async () => null,
        set: async () => "OK",
        setEx: async () => "OK",
    },
}));
jest.mock("../src/services/musicData/charts", () => ({
    loadSongChart: () => mockChart(),
}));
jest.mock("../src/services/catalogSearch/deezerCatalog", () => ({
    findDeezerSong: (...args: unknown[]) => mockDeezer(...args),
}));

import { config } from "../src/config";
import { prisma } from "../src/utils/db";
import {
    fillSongFacts,
    refreshChart,
} from "../src/services/listenerDiscovery/chartSongs";
import { listTrendingSongs } from "../src/services/listenerDiscovery/trendingSongs";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const NOW = new Date("2026-05-10T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY_MS);
const LATER = Date.now() + 60 * 60 * 1000;

const MBID = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

type Song = [artist: string, title: string];
const chart = async (songs: Song[], now = NOW) => {
    mockChart.mockResolvedValue(
        songs.map(([artist, name]) => ({ name, artist: { name: artist } })),
    );
    await refreshChart(now, LATER);
};
const list = (userId = "alice", limit = 20, now = NOW) =>
    listTrendingSongs(userId, limit, now);
const titles = async (...args: Parameters<typeof list>) =>
    (await list(...args)).map(({ title }) => title);

const play = (userId: string, artistId: string, count = 1) =>
    prisma.play.createMany({
        data: Array.from({ length: count }, () => ({
            userId,
            trackId: `${artistId}-0`,
            playedAt: NOW,
            recordedArtist: artistId,
        })),
    });

const dislike = (entityId: string) =>
    prisma.dislikedEntity.create({
        data: { userId: "alice", entityType: "track", entityId },
    });

const seedPeer = (outboundStatus: "ACTIVE" | "OFFLINE") =>
    prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Friend",
            direction: "CONSUMER",
            createdById: "alice",
            outboundStatus,
            baseUrl: "https://friend.example",
            outboundToken: "token",
        },
    });

function testStorage() {
    it("replaces the chart, keeps known facts and looks up new songs only", async () => {
        await chart([
            ["Air", "One"],
            ["Moby", "Two"],
        ]);
        mockDeezer.mockImplementation(async (artist, title) => [
            {
                artist,
                title,
                album: `${title} album`,
                durationSec: 200,
                isrc: null,
                image: "https://covers/1.jpg",
            },
        ]);
        await expect(fillSongFacts(NOW, LATER)).resolves.toBe(2);
        await chart(
            [
                ["Moby", "Two"],
                ["Beck", "Three"],
            ],
            inDays(1),
        );
        await expect(fillSongFacts(inDays(1), LATER)).resolves.toBe(1);
        const songs = await prisma.chartSong.findMany({
            orderBy: { rank: "asc" },
        });
        expect(songs.map(({ title, album }) => [title, album])).toEqual([
            ["Two", "Two album"],
            ["Three", "Three album"],
        ]);
    });

    it("keeps the chart when a refresh fails and drops it after a week", async () => {
        await chart([["Air", "One"]]);
        mockChart.mockRejectedValue(new Error("down"));
        await expect(refreshChart(inDays(1), LATER)).rejects.toThrow("down");
        expect(await titles("alice", 20, inDays(6))).toEqual(["One"]);
        expect(await titles("alice", 20, inDays(8))).toEqual([]);
    });
}

function testOrder() {
    const songs: Song[] = [
        ["Star", "Hit"],
        ["Other", "Tune"],
        ["Moby", "Two"],
        ["Air", "One"],
    ];

    it("keeps chart order for a listener without a match", async () => {
        await chart(songs);
        expect(await titles()).toEqual(["Hit", "Tune", "Two", "One"]);
        expect(await titles("alice", 2)).toEqual(["Hit", "Tune"]);
    });

    it("puts played and similar artists first, for this listener only", async () => {
        await seedArtist({ id: "Air" });
        await prisma.artist.update({
            where: { id: "Air" },
            data: {
                similarArtistsJson: [{ name: "Moby", mbid: null, match: 0.9 }],
            },
        });
        await play("alice", "Air", 5);
        await chart(songs);
        const own = await titles();
        expect(new Set(own.slice(0, 2))).toEqual(new Set(["One", "Two"]));
        expect(own.slice(2)).toEqual(["Hit", "Tune"]);
    });

    it("leaves out disliked and hidden artists", async () => {
        await seedArtist({ id: "Star" });
        await dislike("Star-0");
        await prisma.listenerSuggestion.create({
            data: {
                userId: "alice",
                artistKey: "other",
                artistName: "Other",
                reason: "played",
                reasonArtist: "Air",
                position: 0,
                shelfDay: NOW,
                hiddenAt: NOW,
            },
        });
        // The chart can spell a hidden artist in another way.
        await chart(songs);
        await prisma.listenerSuggestion.updateMany({
            data: {
                artistKey: "o.t.h.e.r",
                artistMbid: `${MBID.slice(0, 9).toUpperCase()}${MBID.slice(9)}`,
            },
        });
        await prisma.chartSong.updateMany({
            where: { title: "Tune" },
            data: { artistMbid: MBID },
        });
        expect(await titles()).toEqual(["Two", "One"]);
        expect(await titles("bob")).toHaveLength(4);
    });
}

function testCopies() {
    // The taste library names songs "<artist id> <number>".
    const song: Song = ["Air", "Air 0"];

    it("attaches the library copy, also under another artist by ISRC", async () => {
        await seedArtist({ id: "Air" });
        await seedArtist({ id: "Soundtrack" });
        await prisma.track.update({
            where: { id: "Soundtrack-0" },
            data: { isrc: "FR-Z11-98-00010" },
        });
        await chart([song, ["Moby", "Theme"], ["Beck", "Loser"]]);
        await prisma.chartSong.updateMany({
            where: { title: "Theme" },
            data: { isrc: "FRZ119800010" },
        });
        const found = new Map(
            (await list()).map((s) => [s.title, s.libraryTrack?.id ?? null]),
        );
        expect(found).toEqual(
            new Map([
                ["Air 0", "Air-0"],
                ["Theme", "Soundtrack-0"],
                ["Loser", null],
            ]),
        );
    });

    it.each([
        "f59c5520-5f46-4d2c-b2c4-822eabf53419",
        "F59C5520-5F46-4D2C-B2C4-822EABF53419",
    ])(
        "finds the copy of a peer that encodes the artist id %s",
        async (mbid) => {
            config.features.federation = true;
            await seedPeer("ACTIVE");
            const encoded = Buffer.from(mbid).toString("base64url");
            await seedArtist({
                id: "Air",
                name: "Spelled Otherwise",
                mbid: `federation:peer:${encoded}`,
                peerId: "peer",
            });
            await chart([song]);
            await prisma.chartSong.updateMany({
                data: { artistMbid: mbid.toLowerCase() },
            });
            expect((await list())[0].libraryTrack?.id).toBe("Air-0");
        },
    );

    it("finds an artist whose name was corrected after the import", async () => {
        await seedArtist({ id: "Air" });
        await prisma.artist.update({
            where: { id: "Air" },
            data: { normalizedName: "the old key" },
        });
        await chart([song]);
        expect((await list())[0].libraryTrack?.id).toBe("Air-0");
    });

    it("leaves out a disliked song and keeps others of its artist", async () => {
        await seedArtist({ id: "Air", tracks: 3 });
        await play("alice", "Air", 10);
        await dislike("Air-0");
        await chart([song, ["Air", "Air 1"]]);
        expect(await titles()).toEqual(["Air 1"]);
        expect(await titles("bob")).toHaveLength(2);
    });

    it("leaves out a song that is disliked on a streaming service", async () => {
        await chart([
            ["Air", "One"],
            ["Air", "Two"],
            ["Moby", "Three"],
            ["Beck", "One"],
        ]);
        const facts = { album: "Album", duration: 180 };
        await prisma.dislikedRemoteTrack.create({
            data: {
                user: { connect: { id: "alice" } },
                trackTidal: {
                    create: {
                        tidalId: 1,
                        title: "One",
                        artist: "Air",
                        ...facts,
                    },
                },
            },
        });
        await prisma.dislikedRemoteTrack.create({
            data: {
                user: { connect: { id: "alice" } },
                trackYtMusic: {
                    create: {
                        videoId: "three",
                        title: "Three",
                        artist: "Moby",
                        ...facts,
                    },
                },
            },
        });
        // Something the listener plays keeps the two artists welcome.
        await seedArtist({ id: "Air" });
        await seedArtist({ id: "Moby" });
        await play("alice", "Air", 4);
        await play("alice", "Moby", 4);
        expect((await titles()).sort()).toEqual(["One", "Two"]);
        expect((await list("bob")).length).toBe(4);
    });

    it("leaves out a song whose mapped copy has another title and is disliked", async () => {
        await seedArtist({ id: "Air", tracks: 2 });
        await play("alice", "Air", 10);
        await chart([0, 1].map((n): Song => ["Air", `Air ${n}`]));
        const video = await prisma.trackYtMusic.create({
            data: {
                videoId: "video",
                title: "A fan upload",
                artist: "Uploader",
                album: "",
                duration: 180,
            },
        });
        await prisma.trackMapping.create({
            data: {
                trackId: "Air-0",
                trackYtMusicId: video.id,
                confidence: 1,
                source: "manual",
            },
        });
        await prisma.dislikedRemoteTrack.create({
            data: { userId: "alice", trackYtMusicId: video.id },
        });
        expect(await titles()).toEqual(["Air 1"]);
    });

    it("fills the places of disliked songs with others of the artist", async () => {
        await seedArtist({ id: "Air", tracks: 4 });
        await play("alice", "Air", 20);
        await dislike("Air-0");
        await dislike("Air-1");
        await chart([0, 1, 2, 3].map((n): Song => ["Air", `Air ${n}`]));
        expect(new Set(await titles())).toEqual(new Set(["Air 2", "Air 3"]));
    });

    it("keeps a removed song disliked and never plays its lost file", async () => {
        await seedArtist({ id: "Air", removed: true });
        await play("alice", "Air", 10);
        await chart([song]);
        expect((await list())[0].libraryTrack).toBeNull();
        await dislike("Air-0");
        expect(await titles()).toEqual([]);
    });

    it.each([
        ["ACTIVE" as const, true, "Air-0"],
        ["OFFLINE" as const, true, null],
        ["ACTIVE" as const, false, null],
    ])(
        "with a peer that is %s and federation %s plays %s",
        async (status, isEnabled, id) => {
            config.features.federation = isEnabled;
            await seedPeer(status);
            await seedArtist({ id: "Air", peerId: "peer" });
            await chart([song]);
            const [{ libraryTrack }] = await list();
            expect(libraryTrack?.id ?? null).toBe(id);
            if (id) {
                expect(libraryTrack).toMatchObject({
                    source: "federated",
                    peer: { name: "Friend", online: true },
                });
            }
        },
    );
}

suite("trending songs PostgreSQL", () => {
    let admin: Client;
    const federation = config.features.federation;
    jest.setTimeout(180_000);

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, db!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    }, 180_000);

    beforeEach(async () => {
        jest.resetAllMocks();
        config.features.federation = federation;
        await clearTasteLibrary();
        await prisma.chartSong.deleteMany();
        await prisma.user.createMany({
            data: ["alice", "bob"].map((id) => ({ id, username: id })),
        });
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, db!);
    });

    describe("stored chart", testStorage);
    describe("order", testOrder);
    describe("library copies", testCopies);
});
