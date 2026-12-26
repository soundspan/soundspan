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

jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async () => null,
        set: async () => "OK",
        setEx: async () => "OK",
    },
}));

import { prisma } from "../src/utils/db";
import { selectLibraryRadioStationTracks } from "../src/services/libraryRadioStationSelection";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";
import { selectTasteTrackIds } from "../src/services/listenerTaste/tasteHints";
import { loadTasteProfile } from "../src/services/listenerTaste/tasteProfile";
import {
    clearRemoteTrackPreference,
    loadRemoteTrackPreference,
    saveRemoteTrackPreference,
    type RemoteTrackRow,
} from "../src/services/remoteTrackPreference";
import {
    findDislikedProviderRows,
    findDislikedTrackIds,
    loadNewestDislikedTrackIds,
    withoutDislikedTracks,
} from "../src/services/trackDislikes";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;

const TIDAL = { provider: "tidal", tidalId: 7 } as const;
const YOUTUBE = { provider: "youtube", videoId: "video" } as const;
const facts = { title: "Song", artist: "Air", album: "Album", duration: 180 };

const seedTidal = async (): Promise<RemoteTrackRow> => {
    const { id } = await prisma.trackTidal.create({
        data: { tidalId: TIDAL.tidalId, ...facts },
    });
    return { provider: "tidal", id };
};
const seedYouTube = async (): Promise<RemoteTrackRow> => {
    const { id } = await prisma.trackYtMusic.create({
        data: { videoId: YOUTUBE.videoId, ...facts },
    });
    return { provider: "youtube", id };
};
const rate = (
    row: RemoteTrackRow,
    signal: "thumbs_up" | "thumbs_down",
    userId = "alice",
) => saveRemoteTrackPreference(userId, row, signal, new Date());
const rateLibrary = (ids: string[], signal: "thumbs_up" | "thumbs_down") =>
    applyTrackPreferenceSignalToTrackIds(
        prisma,
        "alice",
        ids,
        signal,
        new Date(),
    );
const link = (trackId: string, row: RemoteTrackRow, stale = false) =>
    prisma.trackMapping.create({
        data: {
            trackId,
            ...(row.provider === "tidal"
                ? { trackTidalId: row.id }
                : { trackYtMusicId: row.id }),
            confidence: 1,
            source: "manual",
            stale,
        },
    });
const counts = async () => [
    await prisma.likedRemoteTrack.count(),
    await prisma.dislikedRemoteTrack.count(),
];

function testStorage() {
    it.each([
        ["TIDAL", TIDAL, seedTidal],
        ["YouTube Music", YOUTUBE, seedYouTube],
    ])("keeps one signal per %s song", async (_name, identity, seed) => {
        const row = await seed();
        const stored = async () =>
            (await loadRemoteTrackPreference("alice", identity)).state;
        expect(await stored()).toBe("neutral");
        await rate(row, "thumbs_up");
        expect(await stored()).toBe("liked");
        await rate(row, "thumbs_down");
        await rate(row, "thumbs_down");
        expect([await stored(), await counts()]).toEqual(["disliked", [0, 1]]);
        await rate(row, "thumbs_up");
        expect([await stored(), await counts()]).toEqual(["liked", [1, 0]]);
        await rate(row, "thumbs_down");
        await clearRemoteTrackPreference("alice", identity);
        expect([await stored(), await counts()]).toEqual(["neutral", [0, 0]]);
    });

    it("keeps listeners apart and forgets a removed listener", async () => {
        const row = await seedTidal();
        await rate(row, "thumbs_up", "bob");
        await rate(row, "thumbs_down");
        expect(await loadRemoteTrackPreference("bob", TIDAL)).toMatchObject({
            state: "liked",
        });
        await prisma.user.delete({ where: { id: "alice" } });
        expect(await counts()).toEqual([1, 0]);
    });

    it("lets the like win when both rows exist", async () => {
        const row = await seedTidal();
        await seedArtist({ id: "Air" });
        await link("Air-0", row);
        await rate(row, "thumbs_down");
        await prisma.likedRemoteTrack.create({
            data: { userId: "alice", trackTidalId: row.id },
        });
        expect(await loadRemoteTrackPreference("alice", TIDAL)).toMatchObject({
            state: "liked",
        });
        const rows = { tidalIds: [row.id], youtubeIds: [] };
        expect(await findDislikedProviderRows("alice", rows)).toEqual({
            tidalIds: [],
            youtubeIds: [],
        });
        expect((await findDislikedTrackIds("alice", ["Air-0"])).size).toBe(0);
        expect((await loadTasteProfile("alice")).avoidedKeys.size).toBe(0);
    });

    it("refuses a row that names no song or two songs", async () => {
        const tidal = await seedTidal();
        const youtube = await seedYouTube();
        const create = (data: {
            trackTidalId?: string;
            trackYtMusicId?: string;
        }) =>
            prisma.dislikedRemoteTrack.create({
                data: { userId: "alice", ...data },
            });
        await expect(create({})).rejects.toThrow();
        await expect(
            create({ trackTidalId: tidal.id, trackYtMusicId: youtube.id }),
        ).rejects.toThrow();
    });
}

function testLookup() {
    const all = ["a-0", "b-0", "c-0", "d-0"];
    beforeEach(async () => {
        for (const id of ["a", "b", "c", "d"]) await seedArtist({ id });
    });

    it("finds direct dislikes and those of a mapped streaming copy", async () => {
        const tidal = await seedTidal();
        const youtube = await seedYouTube();
        await link("b-0", tidal);
        await link("c-0", youtube);
        await rate(tidal, "thumbs_down");
        await rate(youtube, "thumbs_down");
        await rateLibrary(["a-0"], "thumbs_down");
        expect(await findDislikedTrackIds("alice", all)).toEqual(
            new Set(["a-0", "b-0", "c-0"]),
        );
        expect(await withoutDislikedTracks("alice", all)).toEqual(["d-0"]);
        expect(await withoutDislikedTracks("bob", all)).toEqual(all);
        expect(await withoutDislikedTracks(undefined, all)).toEqual(all);
    });

    it("ignores a stale mapping and a dislike that a like replaced", async () => {
        const tidal = await seedTidal();
        await link("b-0", tidal, true);
        await rate(tidal, "thumbs_down");
        await rateLibrary(["a-0"], "thumbs_down");
        await rateLibrary(["a-0"], "thumbs_up");
        expect(await findDislikedTrackIds("alice", all)).toEqual(new Set());
        expect(await loadNewestDislikedTrackIds("alice")).toEqual([]);
    });
}

function testRecommendations() {
    it("leaves disliked songs out of radio, on every source", async () => {
        for (const id of ["a", "b", "c", "d"]) await seedArtist({ id });
        const tidal = await seedTidal();
        await link("b-0", tidal);
        await rate(tidal, "thumbs_down");
        await rateLibrary(["a-0"], "thumbs_down");
        const { tracks } = await selectLibraryRadioStationTracks({
            type: "discovery",
            limit: 4,
            userId: "alice",
        });
        expect(tracks.map(({ id }) => id).sort()).toEqual(["c-0", "d-0"]);
    });

    it("leaves a song disliked on TIDAL out of the saved choices", async () => {
        await seedArtist({ id: "a", tracks: 3 });
        const tidal = await seedTidal();
        await link("a-1", tidal);
        await rate(tidal, "thumbs_down");
        const ids = await selectTasteTrackIds({
            userId: "alice",
            choices: { artistIds: ["a"], genres: [] },
            limit: 10,
        });
        expect(ids).not.toContain("a-1");
        expect(ids.length).toBeGreaterThan(0);
    });

    it("counts a streaming dislike against its artist", async () => {
        await seedArtist({ id: "Air" });
        await prisma.play.create({
            data: { userId: "alice", trackId: "Air-0" },
        });
        const before = await loadTasteProfile("alice");
        expect(before.seeds.map(({ name }) => name)).toContain("Air");
        await rate(await seedYouTube(), "thumbs_down");
        const after = await loadTasteProfile("alice");
        expect(after.avoidedKeys.has("air")).toBe(true);
        expect(after.seeds.map(({ name }) => name)).not.toContain("Air");
    });
}

suite("track dislikes", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        await clearTasteLibrary();
        await prisma.user.createMany({
            data: ["alice", "bob"].map((id) => ({ id, username: id })),
        });
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });

    describe("storage", testStorage);
    describe("lookup", testLookup);
    describe("recommendations", testRecommendations);
});
