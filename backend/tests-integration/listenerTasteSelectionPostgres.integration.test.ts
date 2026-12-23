import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import {
    clearTasteLibrary,
    seedTasteArtist as seedArtist,
} from "./listenerTasteLibrary";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/utils/redis", () => ({
    redisClient: {
        get: async () => null,
        set: async () => "OK",
        setEx: async () => "OK",
    },
}));

import { config } from "../src/config";
import { selectGenreIds } from "../src/services/libraryRadioGenreCandidates";
import { selectLibraryRadioStationTracks } from "../src/services/libraryRadioStationSelection";
import { saveListeningPreferences } from "../src/services/listenerTaste/listeningPreferences";
import type {
    ArtistCursor,
    GenreCursor,
    PickerQuery,
} from "../src/services/listenerTaste/pickerPages";
import { loadForYouSeedArtistIds } from "../src/services/listenerTaste/forYouSeeds";
import { loadTasteHints } from "../src/services/listenerTaste/tasteHints";
import {
    listArtistChoices,
    listGenreChoices,
} from "../src/services/listenerTaste/tastePickers";
import { previewTasteTracks } from "../src/services/listenerTaste/tastePreview";
import { playTrackKey } from "../src/services/playTrackKey";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const LIMIT = 10;

const seedListener = (id: string) =>
    prisma.user.create({ data: { id, username: id } });

async function seedPeer(id: string) {
    await prisma.federationPeer.create({
        data: {
            id,
            name: "Peer",
            direction: "CONSUMER",
            createdById: "alice",
            baseUrl: "https://peer.example.test",
            outboundToken: "synthetic",
            outboundStatus: "ACTIVE",
        },
    });
}

async function readArtistPages(q: string, limit: number) {
    const found: { id: string; local: boolean }[] = [];
    let cursor: PickerQuery<ArtistCursor>["cursor"] = null;
    for (let page = 0; page < 20; page += 1) {
        const result = await listArtistChoices({ q, limit, cursor });
        found.push(
            ...result.items.map((item) => ({
                id: item.artistId,
                local: item.local,
            })),
        );
        cursor = result.nextCursor;
        if (!cursor) return found;
    }
    throw new Error("Artist paging did not end");
}

async function readGenrePages(q: string, limit: number) {
    const found: string[] = [];
    let cursor: GenreCursor | null = null;
    for (let page = 0; page < 20; page += 1) {
        const result = await listGenreChoices({ q, limit, cursor });
        found.push(...result.items.map((item) => item.genre));
        cursor = result.nextCursor;
        if (!cursor) return found;
    }
    throw new Error("Genre paging did not end");
}

/** A library play as the recorder stores it. */
const libraryPlay = (trackId: string, artist: string, playedAt?: Date) => ({
    userId: "alice",
    trackId,
    playedAt,
    recordedTrackKey: playTrackKey({ source: "local", trackId }),
    recordedArtist: artist,
});

const playTidal = (userId: string, tidalId: number, artist: string) =>
    prisma.play.create({
        data: {
            user: { connect: { id: userId } },
            source: "TIDAL",
            recordedTrackKey: playTrackKey({
                source: "tidal",
                tidalTrackId: tidalId,
            }),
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

const genreNames = async (q = "") =>
    (await listGenreChoices({ q, limit: 50, cursor: null })).items;

function testArtistPicker() {
    it("lists each visible artist once, local first, on any page size", async () => {
        await seedPeer("peer");
        await seedArtist({
            id: "a-peer",
            peerId: "peer",
            location: "FEDERATED",
        });
        for (const id of ["b", "c", "d"]) await seedArtist({ id });
        await seedArtist({ id: "removed", removed: true });
        await seedArtist({ id: "catalog", location: "CATALOG" });
        const expected = [
            { id: "b", local: true },
            { id: "c", local: true },
            { id: "d", local: true },
            { id: "a-peer", local: false },
        ];
        for (const limit of [1, 2, 3, 4, 50]) {
            expect(await readArtistPages("", limit)).toEqual(expected);
        }
    });

    it("hides a peer artist whose only track duplicates a local one", async () => {
        await seedPeer("peer");
        await seedArtist({ id: "local" });
        await seedArtist({ id: "copy", peerId: "peer", location: "FEDERATED" });
        await prisma.track.update({
            where: { id: "copy-0" },
            data: { dedupOfTrackId: "local-0" },
        });
        expect(await readArtistPages("", 10)).toEqual([
            { id: "local", local: true },
        ]);
    });

    it("matches display names and treats wildcards as text", async () => {
        await seedArtist({
            id: "a",
            name: "Prince",
            displayName: "The Artist",
        });
        await seedArtist({ id: "b", name: "100% Pure" });
        expect(await readArtistPages("the ART", 5)).toHaveLength(1);
        expect(await readArtistPages("prince", 5)).toHaveLength(1);
        expect((await readArtistPages("%", 5)).map((row) => row.id)).toEqual([
            "b",
        ]);
    });
}

function testGenrePicker() {
    it("offers rare genres from every matched field, and each one selects tracks", async () => {
        await seedArtist({
            id: "a",
            genres: ["Trip Hop"],
            userGenres: ["Dub"],
            lastfmTags: ["downtempo"],
            essentiaGenres: ["Electronic---Ambient"],
        });
        await seedArtist({ id: "gone", removed: true, genres: ["Polka"] });
        const genres = (await genreNames()).map((item) => item.genre).sort();
        expect(genres).toEqual([
            "downtempo",
            "dub",
            "electronic---ambient",
            "trip hop",
        ]);
        for (const genre of genres) {
            expect(await selectGenreIds(prisma, genre, 5)).toEqual(["a-0"]);
        }
    });

    it("folds case into one row and keeps the most used label", async () => {
        await seedArtist({ id: "a", tracks: 3, genres: ["Hip Hop"] });
        await seedArtist({ id: "b", genres: ["hip hop"] });
        expect(await genreNames("HIP")).toEqual([
            { genre: "hip hop", label: "Hip Hop", local: true },
        ]);
    });

    it("lists local genres before peer genres and leaves out artist names", async () => {
        await seedPeer("peer");
        await seedArtist({
            id: "far",
            tracks: 5,
            peerId: "peer",
            location: "FEDERATED",
            genres: ["Zouk"],
        });
        await seedArtist({ id: "near", genres: ["Blues", "near"] });
        expect(await genreNames()).toEqual([
            { genre: "blues", label: "Blues", local: true },
            { genre: "zouk", label: "Zouk", local: false },
        ]);
    });
}

function testGenrePaging() {
    it("walks every match once in one order on any page size", async () => {
        await seedArtist({
            id: "a",
            genres: ["Rock", "ärock", "rock-steady", "Zrock"],
        });
        await seedArtist({ id: "b", tracks: 2, genres: ["Rock", "Jazz"] });
        const expected = await readGenrePages("ROCK", 50);
        expect(expected[0]).toBe("rock");
        expect([...expected].sort()).toEqual(
            ["rock", "rock-steady", "zrock", "ärock"].sort(),
        );
        for (const limit of [1, 2, 3]) {
            expect(await readGenrePages("ROCK", limit)).toEqual(expected);
        }
    });

    it("continues after a cursor whose genre left the library", async () => {
        await seedArtist({ id: "a", genres: ["Jazz", "Soul"] });
        const page = await listGenreChoices({
            q: "",
            limit: 5,
            cursor: { local: true, weight: 1, genre: "kraut" },
        });
        expect(page.items.map((item) => item.genre)).toEqual(["soul"]);
    });

    it("treats wildcards as text and leaves out overlong tags", async () => {
        await seedArtist({
            id: "a",
            genres: ["100% Dub", "x".repeat(100), "y".repeat(101)],
        });
        expect(await readGenrePages("%", 5)).toEqual(["100% dub"]);
        expect(await readGenrePages("xx", 5)).toHaveLength(1);
        expect(await readGenrePages("yy", 5)).toEqual([]);
    });

    it("saves a genre whose tag has stray whitespace", async () => {
        await seedArtist({ id: "a", lastfmTags: ["\tDub\u00a0"] });
        const saved = await saveListeningPreferences("alice", {
            artists: [],
            genres: await readGenrePages("dub", 5),
        });
        expect(saved.genres).toEqual([{ genre: "dub", label: "Dub" }]);
    });
}

function testPlayableNow() {
    const choices = { artists: [{ artistId: "far" }], genres: ["zouk"] };
    const previewIds = async () =>
        (await previewTasteTracks("alice", choices)).map((track) => track.id);
    beforeEach(async () => {
        jest.replaceProperty(config.features, "federation", true);
        await seedPeer("peer");
        await seedArtist({
            id: "far",
            peerId: "peer",
            location: "FEDERATED",
            genres: ["Zouk"],
        });
        await seedArtist({ id: "near" });
    });
    afterEach(() => jest.restoreAllMocks());

    it.each([
        ["offline", { outboundStatus: "OFFLINE" }],
        ["revoked", { outboundStatus: "REVOKED" }],
        ["without an address", { baseUrl: null }],
        ["without a token", { outboundToken: "" }],
    ] as const)(
        "leaves out tracks of a peer that is %s",
        async (_state, data) => {
            expect(await previewIds()).toEqual(["far-0"]);
            await prisma.federationPeer.update({ where: { id: "peer" }, data });
            expect(await previewIds()).toEqual([]);
        },
    );

    it("keeps an offline peer's artist available and out of Favorites", async () => {
        await prisma.federationPeer.update({
            where: { id: "peer" },
            data: { outboundStatus: "OFFLINE" },
        });
        const saved = await saveListeningPreferences("alice", choices);
        expect(saved.artists[0]).toMatchObject({ available: true });
        const { tracks } = await selectLibraryRadioStationTracks({
            type: "favorites",
            limit: LIMIT,
            userId: "alice",
        });
        expect(tracks.map((track) => track.id)).toEqual(["near-0"]);
    });

    it.each([
        [
            "offline",
            () =>
                prisma.federationPeer.update({
                    where: { id: "peer" },
                    data: { outboundStatus: "OFFLINE" },
                }),
        ],
        [
            "disliked",
            () =>
                dislike(
                    "alice",
                    Array.from({ length: 90 }, (_, index) => `tagged-${index}`),
                ),
        ],
    ])(
        "reaches artist genres when every tagged track is %s",
        async (_state, block) => {
            await seedArtist({
                id: "tagged",
                tracks: 90,
                peerId: "peer",
                location: "FEDERATED",
                lastfmTags: ["Fado"],
            });
            await seedArtist({ id: "local", genres: ["Fado"] });
            await block();
            const preview = await previewTasteTracks("alice", {
                artists: [],
                genres: ["fado"],
            });
            expect(preview.map((track) => track.id)).toEqual(["local-0"]);
            // The genre station keeps its unfiltered pool.
            const station = await selectGenreIds(prisma, "fado", 5);
            expect(station.every((id) => id.startsWith("tagged"))).toBe(true);
        },
    );

    it("lets a later like undo a dislike in the genre pool", async () => {
        await seedArtist({ id: "liked", lastfmTags: ["Fado"] });
        await dislike("alice", ["liked-0"]);
        await prisma.likedTrack.create({
            data: {
                userId: "alice",
                trackId: "liked-0",
                likedAt: new Date(Date.now() + 60_000),
            },
        });
        const preview = await previewTasteTracks("alice", {
            artists: [],
            genres: ["fado"],
        });
        expect(preview.map((track) => track.id)).toEqual(["liked-0"]);
    });

    it("leaves out peer tracks while federation is off", async () => {
        jest.replaceProperty(config.features, "federation", false);
        expect(await previewIds()).toEqual([]);
    });
}

function testPreviewReferences() {
    it("resolves a saved artist only for its own listener", async () => {
        await seedListener("bob");
        await seedArtist({ id: "old", name: "Same", mbid: "stable" });
        const { artists } = await saveListeningPreferences("alice", {
            artists: [{ artistId: "old" }],
            genres: [],
        });
        await prisma.artist.delete({ where: { id: "old" } });
        await seedArtist({ id: "new", name: "Same", mbid: "stable" });
        const body = {
            artists: [{ preferenceId: artists[0].preferenceId }],
            genres: [],
        };
        const own = await previewTasteTracks("alice", body);
        expect(own.map((track) => track.id)).toEqual(["new-0"]);
        expect(await previewTasteTracks("bob", body)).toEqual([]);
    });
}

function testForYouSeeds() {
    it("lets saved artists fill seeds only until three artists were ever played", async () => {
        for (const id of ["a", "b", "c", "wish"]) {
            await seedArtist({ id, tracks: 2 });
        }
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "wish" }],
            genres: [],
        });
        const play = (trackId: string, count: number, year: number) =>
            prisma.play.createMany({
                data: Array.from({ length: count }, () =>
                    libraryPlay(
                        trackId,
                        trackId.split("-")[0],
                        new Date(Date.UTC(year, 0)),
                    ),
                ),
            });
        await play("a-0", 50, 2026);
        await play("b-0", 1, 2020);
        expect(await loadForYouSeedArtistIds("alice")).toEqual(["a", "wish"]);
        await play("c-0", 1, 2020);
        expect(await loadForYouSeedArtistIds("alice")).toEqual(["a"]);
    });

    it("counts played artists whose music was permanently deleted", async () => {
        for (const id of ["a", "b", "c", "wish"]) await seedArtist({ id });
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "wish" }],
            genres: [],
        });
        await prisma.play.createMany({
            data: ["a", "b", "c"].map((id) => libraryPlay(`${id}-0`, id)),
        });
        await prisma.artist.deleteMany({ where: { id: { in: ["b", "c"] } } });
        expect(await loadForYouSeedArtistIds("alice")).toEqual(["a"]);
    });

    it("counts provider artists by name across every source", async () => {
        await seedArtist({ id: "air", name: "Air" });
        await seedArtist({ id: "wish" });
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "wish" }],
            genres: [],
        });
        await prisma.play.create({
            data: libraryPlay("air-0", "Air"),
        });
        await playTidal("alice", 1, "AIR");
        await playTidal("alice", 2, "Moby");
        expect(await loadForYouSeedArtistIds("alice")).toEqual(["air", "wish"]);
        await prisma.play.create({
            data: {
                user: { connect: { id: "alice" } },
                source: "YOUTUBE_MUSIC",
                recordedArtist: "Zero 7",
                trackYtMusic: {
                    create: {
                        videoId: "video",
                        title: "Song",
                        artist: "Zero 7",
                        album: "Album",
                        duration: 180,
                    },
                },
            },
        });
        expect(await loadForYouSeedArtistIds("alice")).toEqual(["air"]);
    });
}

/** 60 neutral artists come first in the random order. The favorite is last. */
async function seedFixedLibrary() {
    for (let index = 0; index < 60; index += 1) {
        await seedArtist({ id: `neutral-${index}`, random: index / 100 });
    }
    await seedArtist({
        id: "favorite",
        tracks: 4,
        genres: ["Dub"],
        random: 0.99,
    });
    // Start every neutral sample at the lowest random key.
    jest.spyOn(Math, "random").mockReturnValue(0);
}

const favoriteIds = (tracks: { id: string }[]) =>
    tracks.map((t) => t.id).filter((id) => id.startsWith("favorite"));
const favoritesRadio = async (userId: string) => {
    const { tracks } = await selectLibraryRadioStationTracks({
        type: "favorites",
        limit: LIMIT,
        userId,
    });
    return tracks;
};
const dislike = (userId: string, ids: string[]) =>
    applyTrackPreferenceSignalToTrackIds(
        prisma,
        userId,
        ids,
        "thumbs_down",
        new Date(),
    );

function testInitialSelection() {
    beforeEach(seedFixedLibrary);
    afterEach(() => jest.restoreAllMocks());

    it.each([
        ["artist", { artists: [{ artistId: "favorite" }], genres: [] }],
        ["genre", { artists: [], genres: ["dub"] }],
    ])(
        "a saved %s changes the first Favorites selection",
        async (_kind, choices) => {
            await seedListener("bob");
            expect(favoriteIds(await favoritesRadio("alice"))).toEqual([]);
            await saveListeningPreferences("alice", choices);
            const selected = await favoritesRadio("alice");
            expect(selected).toHaveLength(LIMIT);
            expect(favoriteIds(selected)).toHaveLength(3);
            expect(favoriteIds(await favoritesRadio("bob"))).toEqual([]);
        },
    );

    it("lets a later dislike win over a saved artist", async () => {
        const choices = {
            artists: [{ artistId: "favorite" }],
            genres: ["dub"],
        };
        await saveListeningPreferences("alice", choices);
        await dislike("alice", ["favorite-0", "favorite-1", "favorite-2"]);
        expect(favoriteIds(await favoritesRadio("alice"))).toEqual([
            "favorite-3",
        ]);
        const preview = await previewTasteTracks("alice", choices);
        expect(preview.map((track) => track.id)).toEqual(["favorite-3"]);
        await dislike("alice", ["favorite-3", "neutral-0"]);
        const ids = (await favoritesRadio("alice")).map((track) => track.id);
        expect(ids).toHaveLength(LIMIT);
        expect(favoriteIds(ids.map((id) => ({ id })))).toEqual([]);
        expect(ids).not.toContain("neutral-0");
        expect(await previewTasteTracks("alice", choices)).toEqual([]);
    });

    it("samples the one track of an artist that is not disliked", async () => {
        await seedArtist({ id: "deep", tracks: 120 });
        await dislike(
            "alice",
            Array.from({ length: 119 }, (_, index) => `deep-${index}`),
        );
        const preview = await previewTasteTracks("alice", {
            artists: [{ artistId: "deep" }],
            genres: [],
        });
        expect(preview.map((track) => track.id)).toEqual(["deep-119"]);
    });

    it("reads artist genres when one artist holds all tagged tracks", async () => {
        await seedArtist({ id: "crowd", tracks: 100, lastfmTags: ["Fado"] });
        const others = Array.from(
            { length: 14 },
            (_, index) => `fado-${index}`,
        );
        for (const id of others) await seedArtist({ id, genres: ["Fado"] });
        const preview = await previewTasteTracks("alice", {
            artists: [],
            genres: ["fado"],
        });
        expect(preview).toHaveLength(20);
    });

    it("keeps a one-track artist beside one with many tracks", async () => {
        await seedArtist({ id: "huge", tracks: 300, random: 0.1 });
        await seedArtist({ id: "small", random: 0.9 });
        const preview = await previewTasteTracks("alice", {
            artists: [{ artistId: "huge" }, { artistId: "small" }],
            genres: [],
        });
        expect(preview.map((track) => track.id)).toContain("small-0");
    });

    it("lets listening history take over", async () => {
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "favorite" }],
            genres: [],
        });
        const play = (count: number) =>
            prisma.play.createMany({
                data: Array.from({ length: count }, (_, index) =>
                    libraryPlay(`neutral-${index}-0`, `neutral-${index}`),
                ),
            });
        await play(10);
        await play(10);
        expect((await loadTasteHints("alice")).weight).toBeCloseTo(0.8);
        await prisma.artist.delete({ where: { id: "neutral-9" } });
        expect((await loadTasteHints("alice")).weight).toBeCloseTo(0.8);
        expect(favoriteIds(await favoritesRadio("alice"))).toEqual([]);
        await seedArtist({ id: "neutral-9" });
        await play(50);
        expect((await loadTasteHints("alice")).weight).toBe(0);
    });

    it("ignores saved choices in Favorites after a play on any source", async () => {
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "favorite" }],
            genres: [],
        });
        await playTidal("alice", 1, "Moby");
        expect(favoriteIds(await favoritesRadio("alice"))).toEqual([]);
    });

    it("writes no plays, likes, dislikes or playlists", async () => {
        const activity = () =>
            Promise.all([
                prisma.play.count(),
                prisma.likedTrack.count(),
                prisma.dislikedEntity.count(),
                prisma.playlist.count(),
                prisma.downloadJob.count(),
            ]);
        await previewTasteTracks("alice", {
            artists: [{ artistId: "favorite" }],
            genres: ["dub"],
        });
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "favorite" }],
            genres: ["dub"],
        });
        await favoritesRadio("alice");
        expect(await activity()).toEqual([0, 0, 0, 0, 0]);
    });
}

suite("listener taste selection", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !db) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, db);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    beforeEach(async () => {
        await clearTasteLibrary();
        await seedListener("alice");
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && db) await dropScaleDatabase(admin, db);
    });
    describe("artist picker", testArtistPicker);
    describe("genre picker", testGenrePicker);
    describe("genre paging", testGenrePaging);
    describe("tracks that can play now", testPlayableNow);
    describe("preview references", testPreviewReferences);
    describe("For You seeds", testForYouSeeds);
    describe("initial selection", testInitialSelection);
});
