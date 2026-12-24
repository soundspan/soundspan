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

const mockResolve = jest.fn();
const mockPeek = jest.fn();
jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async () => null,
        set: async () => "OK",
        setEx: async () => "OK",
    },
}));
jest.mock("../src/services/metadata/artistImageResolver", () => ({
    resolveArtistImage: (...args: unknown[]) => mockResolve(...args),
    peekArtistImages: (...args: unknown[]) => mockPeek(...args),
}));

import { prisma } from "../src/utils/db";
import {
    findSuggestionImage,
    listArtistSuggestions,
    prepareArtistSuggestions,
    pruneArtistSuggestions,
    setSuggestionHidden,
} from "../src/services/listenerDiscovery/artistSuggestions";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";
import { saveListeningPreferences } from "../src/services/listenerTaste/listeningPreferences";
import { loadTasteProfile } from "../src/services/listenerTaste/tasteProfile";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const NOW = new Date("2026-05-10T12:00:00Z");
const TOMORROW = new Date("2026-05-11T12:00:00Z");

const seedListener = (id: string) =>
    prisma.user.create({ data: { id, username: id } });

/** A library artist whose stored similar artists are `names`. */
async function seedWithSimilar(id: string, names: string[]) {
    await seedArtist({ id });
    await prisma.artist.update({
        where: { id },
        data: {
            similarArtistsJson: names.map((name, index) => ({
                name,
                mbid: null,
                match: 1 - index / 100,
            })),
        },
    });
}

const numbered = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${prefix} ${index}`);

const playLibrary = (userId: string, artistId: string, count = 1) =>
    prisma.play.createMany({
        data: Array.from({ length: count }, () => ({
            userId,
            trackId: `${artistId}-0`,
            playedAt: NOW,
            recordedArtist: artistId,
        })),
    });

const playTidal = (userId: string, tidalId: number, artist: string) =>
    prisma.play.create({
        data: {
            user: { connect: { id: userId } },
            source: "TIDAL",
            playedAt: NOW,
            recordedArtist: artist,
            trackTidal: {
                create: {
                    tidalId,
                    title: "Song",
                    artist,
                    album: "Album",
                    duration: 180,
                },
            },
        },
    });

const dislike = (userId: string, trackIds: string[]) =>
    applyTrackPreferenceSignalToTrackIds(
        prisma,
        userId,
        trackIds,
        "thumbs_down",
        NOW,
    );

const names = async (userId = "alice", now = NOW, limit = 20) =>
    (await listArtistSuggestions(userId, limit, now)).map(({ name }) => name);

const seedNames = async (userId = "alice") =>
    (await loadTasteProfile(userId, NOW)).seeds.map(({ name }) => name);

function testShelf() {
    it("suggests stored similar artists that the library lacks", async () => {
        await seedWithSimilar("air", ["New One", "Owned", "Moby"]);
        await seedArtist({ id: "owned", name: "Owned" });
        await playLibrary("alice", "air", 2);
        await playTidal("alice", 1, "Moby");
        expect(await listArtistSuggestions("alice", 20, NOW)).toEqual([
            {
                id: expect.any(String),
                name: "New One",
                mbid: null,
                coverArt: null,
                coverPending: true,
                reason: "played",
                reasonArtist: "air",
            },
        ]);
        expect(mockResolve).not.toHaveBeenCalled();
    });

    it("skips artists without stored neighbors and falls back to the library", async () => {
        await seedWithSimilar("air", ["New"]);
        for (let id = 0; id < 45; id += 1) {
            await playTidal("alice", id, `Streamed ${id}`);
        }
        const [first] = await listArtistSuggestions("alice", 20, NOW);
        expect(first).toMatchObject({ name: "New", reason: "library" });
        await prisma.listenerSuggestion.deleteMany();
        await playLibrary("alice", "air");
        const [second] = await listArtistSuggestions("alice", 20, NOW);
        expect(second).toMatchObject({ name: "New", reason: "played" });
    });

    it("leaves out artists of the listener's own liked provider songs", async () => {
        await seedListener("bob");
        await seedWithSimilar("air", ["Streamed"]);
        await playLibrary("alice", "air");
        await playLibrary("bob", "air");
        await prisma.artist.create({
            data: {
                mbid: "temp-remote-s",
                name: "Streamed",
                normalizedName: "streamed",
                tracksTidal: {
                    create: {
                        tidalId: 7,
                        title: "Song",
                        artist: "Streamed",
                        album: "Album",
                        duration: 180,
                    },
                },
            },
        });
        expect(await names()).toEqual(["Streamed"]);
        const { id } = await prisma.trackTidal.findFirstOrThrow();
        await prisma.likedRemoteTrack.create({
            data: { userId: "alice", trackTidalId: id },
        });
        expect(await names()).toEqual([]);
        expect(await names("bob")).toEqual(["Streamed"]);
    });

    it("drops an artist whose album holds a song liked today", async () => {
        await seedWithSimilar("air", ["Album Artist"]);
        await playLibrary("alice", "air");
        expect(await names()).toEqual(["Album Artist"]);
        const { id } = await prisma.trackTidal.create({
            data: {
                tidalId: 8,
                title: "Song",
                artist: "Somebody",
                album: "Album",
                duration: 180,
                albumEntity: {
                    create: {
                        rgMbid: "remote:8",
                        title: "Album",
                        primaryType: "Album",
                        location: "REMOTE",
                        artist: {
                            create: {
                                mbid: "temp-remote-aa",
                                name: "Album Artist",
                                normalizedName: "album artist",
                            },
                        },
                    },
                },
            },
        });
        await prisma.likedRemoteTrack.create({
            data: { userId: "alice", trackTidalId: id },
        });
        expect(await names()).toEqual([]);
    });

    it("never moves the day of the last visit back", async () => {
        await seedWithSimilar("air", ["New"]);
        await playLibrary("alice", "air");
        await names("alice", TOMORROW);
        await names("alice", NOW);
        const { shownOn } = await prisma.listenerSuggestion.findFirstOrThrow();
        expect(shownOn).toEqual(new Date("2026-05-11T00:00:00Z"));
    });

    it("recognizes an owned artist whose name was corrected", async () => {
        await seedWithSimilar("air", ["The Weekend"]);
        await seedArtist({ id: "w", name: "The Weeknd" });
        await prisma.artist.update({
            where: { id: "w" },
            data: { name: "The Weekend" },
        });
        await playLibrary("alice", "air");
        expect(await names()).toEqual([]);
    });

    it("rests only the artists that the listener received", async () => {
        await seedWithSimilar("air", numbered("New", 40));
        await playLibrary("alice", "air");
        const today = await names();
        const tomorrow = await names("alice", TOMORROW);
        const repeated = tomorrow.filter((name) => today.includes(name));
        expect(repeated.length).toBeLessThanOrEqual(5);
    });

    it("lets a late draw of yesterday leave today's shelf alone", async () => {
        await seedWithSimilar("air", numbered("New", 60));
        await playLibrary("alice", "air");
        const profile = await loadTasteProfile("alice", NOW);
        let today: string[] = [];
        const original = prisma.$transaction.bind(prisma);
        const spy = jest.spyOn(prisma, "$transaction");
        // Tomorrow's visit commits while the older draw waits to write.
        spy.mockImplementationOnce((async (work: never) => {
            today = await names("alice", TOMORROW);
            return original(work);
        }) as never);
        await prepareArtistSuggestions("alice", profile, NOW);
        spy.mockRestore();
        expect(today).toHaveLength(20);
        expect(await names("alice", TOMORROW)).toEqual(today);
    });

    it("forgets old suggestions but keeps hidden ones", async () => {
        await seedWithSimilar("air", ["One", "Two"]);
        await playLibrary("alice", "air");
        const [first] = await listArtistSuggestions("alice", 20, NOW);
        await setSuggestionHidden("alice", first.id, true);
        const inDays = (days: number) =>
            new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);
        expect(await pruneArtistSuggestions(inDays(89))).toBe(0);
        expect(await pruneArtistSuggestions(inDays(92))).toBe(1);
        const left = await prisma.listenerSuggestion.findMany();
        expect(left.map(({ id }) => id)).toEqual([first.id]);
    });

    it("suggests an artist that has only a catalog row", async () => {
        await seedWithSimilar("air", ["Catalog"]);
        await seedArtist({ id: "c", name: "Catalog", location: "CATALOG" });
        await playLibrary("alice", "air");
        expect(await names()).toEqual(["Catalog"]);
    });

    it("keeps the shelf all day and changes it the next day", async () => {
        await seedWithSimilar("air", numbered("New", 100));
        await playLibrary("alice", "air");
        const today = await names();
        expect(today).toHaveLength(20);
        await seedWithSimilar("other", numbered("Other", 100));
        await playLibrary("alice", "other", 50);
        expect(await names()).toEqual(today);
        expect(await names("alice", TOMORROW)).not.toEqual(today);
    });

    it("stores one shelf when the first visits arrive together", async () => {
        await seedWithSimilar("air", numbered("New", 100));
        await playLibrary("alice", "air");
        const shelves = await Promise.all(
            Array.from({ length: 5 }, () => names()),
        );
        for (const shelf of shelves) expect(shelf).toEqual(shelves[0]);
        expect(await prisma.listenerSuggestion.count()).toBe(40);
    });

    it("drops an artist once the library has it, and fills the place", async () => {
        await seedWithSimilar("air", numbered("New", 30));
        await playLibrary("alice", "air");
        const [first, ...rest] = await names();
        await seedArtist({ id: "arrived", name: first });
        const after = await names();
        expect(after).toHaveLength(20);
        expect(after.slice(0, 19)).toEqual(rest);
    });
}

function testHiding() {
    beforeEach(async () => {
        await seedWithSimilar("air", ["One", "Two"]);
        await playLibrary("alice", "air");
    });

    it("hides an artist for good, and undo brings it back", async () => {
        const [first, second] = await listArtistSuggestions("alice", 20, NOW);
        expect(await setSuggestionHidden("alice", first.id, true)).toBe(true);
        expect(await names()).toEqual([second.name]);
        expect(await names("alice", TOMORROW)).toEqual([second.name]);
        await setSuggestionHidden("alice", first.id, false);
        const later = new Date("2026-05-12T12:00:00Z");
        expect((await names("alice", later)).sort()).toEqual(["One", "Two"]);
    });

    it("keeps a hidden artist hidden under another spelling", async () => {
        const mbid = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        const rename = (name: string) =>
            prisma.artist.update({
                where: { id: "air" },
                data: { similarArtistsJson: [{ name, mbid, match: 1 }] },
            });
        await rename("Prince");
        const [prince] = await listArtistSuggestions("alice", 20, NOW);
        await setSuggestionHidden("alice", prince.id, true);
        await rename("The Artist");
        expect(await names("alice", TOMORROW)).toEqual([]);

        // Hiding the older row also hides the spelling on today's shelf.
        await setSuggestionHidden("alice", prince.id, false);
        expect(await names("alice", TOMORROW)).toEqual(["The Artist"]);
        await setSuggestionHidden("alice", prince.id, true);
        expect(await names("alice", TOMORROW)).toEqual([]);
    });

    it("keeps a new spelling off a shelf drawn while its artist is hidden", async () => {
        const mbid = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
        const setSimilar = (name: string) =>
            prisma.artist.update({
                where: { id: "air" },
                data: {
                    similarArtistsJson: [
                        { name, mbid, match: 1 },
                        { name: "Other", mbid: null, match: 1 },
                    ],
                },
            });
        await setSimilar("Prince");
        const shelf = await listArtistSuggestions("alice", 20, NOW);
        const prince = shelf.find(({ name }) => name === "Prince")!;
        await setSimilar("The Artist");
        const profile = await loadTasteProfile("alice", TOMORROW);
        const original = prisma.$transaction.bind(prisma);
        const spy = jest.spyOn(prisma, "$transaction");
        spy.mockImplementationOnce((async (work: never) => {
            await setSuggestionHidden("alice", prince.id, true);
            return original(work);
        }) as never);
        await prepareArtistSuggestions("alice", profile, TOMORROW);
        spy.mockRestore();
        expect(await names("alice", TOMORROW)).toEqual(["Other"]);
    });

    it("keeps one listener's suggestions out of reach of another", async () => {
        await seedListener("bob");
        const [first] = await listArtistSuggestions("alice", 20, NOW);
        expect(await setSuggestionHidden("bob", first.id, true)).toBe(false);
        expect(await findSuggestionImage("bob", first.id)).toBeNull();
        expect(mockResolve).not.toHaveBeenCalled();
        expect(await names()).toHaveLength(2);
    });

    it("looks up the picture of a listener's own suggestion", async () => {
        mockResolve.mockResolvedValue({ url: "https://img/1" });
        const [first] = await listArtistSuggestions("alice", 20, NOW);
        expect(await findSuggestionImage("alice", first.id)).toEqual({
            coverArt: "https://img/1",
        });
        expect(mockResolve).toHaveBeenCalledWith({
            artistName: first.name,
            mbid: null,
        });
    });
}

function testTaste() {
    it("counts plays and likes the same from every source", async () => {
        await seedArtist({ id: "local" });
        await playLibrary("alice", "local", 2);
        await playTidal("alice", 1, "Streamed");
        await playTidal("alice", 2, "Streamed");
        await playTidal("alice", 3, "Streamed");
        const { id } = await prisma.trackYtMusic.create({
            data: {
                videoId: "v",
                title: "Song",
                artist: "Liked",
                album: "Album",
                duration: 180,
            },
        });
        await prisma.likedRemoteTrack.create({
            data: { userId: "alice", trackYtMusicId: id },
        });
        expect(await seedNames()).toEqual(["Liked", "Streamed", "local"]);
    });

    it.each([
        ["Album Artist", "Album Artist"],
        ["Various Artists", "Somebody"],
    ])(
        "credits a provider song on an album by %s to %s",
        async (name, credited) => {
            await seedArtist({ id: "album-artist", name });
            await playTidal("alice", 1, "Somebody");
            await prisma.trackTidal.update({
                where: { tidalId: 1 },
                data: { albumId: "album-artist" },
            });
            expect(await seedNames()).toEqual([credited]);
            const { knownKeys } = await loadTasteProfile("alice", NOW);
            expect(knownKeys.has("somebody")).toBe(true);
        },
    );

    it.each([
        ["both spellings", ["The Artist", "Prince"]],
        ["only the other spelling", ["The Artist"]],
    ])(
        "never suggests a disliked artist when Last.fm knows %s",
        async (_case, similar) => {
            const mbid = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";
            await seedWithSimilar("air", []);
            await prisma.artist.update({
                where: { id: "air" },
                data: {
                    similarArtistsJson: similar.map((name) => ({
                        name,
                        mbid,
                        match: 1,
                    })),
                },
            });
            await seedArtist({ id: "prince", name: "Prince", mbid });
            await playLibrary("alice", "air");
            await dislike("alice", ["prince-0"]);
            await prisma.album.update({
                where: { id: "prince" },
                data: { location: "CATALOG" },
            });
            expect(await names()).toEqual([]);
        },
    );

    it("still counts plays of music that was deleted", async () => {
        await seedArtist({ id: "gone" });
        await playLibrary("alice", "gone");
        await prisma.artist.delete({ where: { id: "gone" } });
        expect(await seedNames()).toEqual(["gone"]);
    });

    it("lets dislikes silence an artist and never suggests it", async () => {
        await seedWithSimilar("air", ["Loud", "New"]);
        await seedArtist({ id: "loud", name: "Loud", tracks: 2 });
        await playLibrary("alice", "air", 3);
        await playLibrary("alice", "loud", 2);
        await dislike("alice", ["loud-0"]);
        await prisma.album.update({
            where: { id: "loud" },
            data: { location: "CATALOG" },
        });
        expect(await seedNames()).toEqual(["air"]);
        expect(await names()).toEqual(["New"]);
    });

    it("starts a listener from saved artists and genres", async () => {
        await seedArtist({ id: "wish" });
        await seedArtist({ id: "dubber", genres: ["Dub"] });
        await seedArtist({ id: "neutral", tracks: 9 });
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "wish" }],
            genres: ["dub"],
        });
        const { seeds } = await loadTasteProfile("alice", NOW);
        expect(seeds.map(({ name, origin }) => [name, origin])).toEqual([
            ["wish", "picked"],
            ["dubber", "library"],
        ]);
    });

    it("starts a listener without picks from the largest library artists", async () => {
        await seedArtist({ id: "a-small" });
        await seedArtist({ id: "z-large", tracks: 5 });
        await prisma.artist.update({
            where: { id: "z-large" },
            data: { totalTrackCount: 5 },
        });
        expect(await seedNames()).toEqual(["z-large", "a-small"]);
    });

    it("does not revive an artist whose dislikes cancel the plays", async () => {
        await seedArtist({ id: "even" });
        await seedArtist({ id: "other" });
        await playLibrary("alice", "even", 3);
        await dislike("alice", ["even-0"]);
        expect(await seedNames()).toEqual(["other"]);
    });

    it("ignores other listeners", async () => {
        await seedListener("bob");
        await seedArtist({ id: "a" });
        await seedArtist({ id: "b" });
        await playLibrary("bob", "a", 5);
        await playLibrary("alice", "b");
        expect(await seedNames()).toEqual(["b"]);
    });
}

suite("artist suggestions", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        mockPeek.mockResolvedValue(new Map());
        await clearTasteLibrary();
        await seedListener("alice");
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    describe("shelf", testShelf);
    describe("hiding", testHiding);
    describe("taste", testTaste);
});
