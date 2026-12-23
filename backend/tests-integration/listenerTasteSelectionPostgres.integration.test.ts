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

import { selectGenreIds } from "../src/services/libraryRadioGenreCandidates";
import { selectLibraryRadioStationTracks } from "../src/services/libraryRadioStationSelection";
import { saveListeningPreferences } from "../src/services/listenerTaste/listeningPreferences";
import type {
    ArtistCursor,
    PickerQuery,
} from "../src/services/listenerTaste/pickerPages";
import { loadTasteHints } from "../src/services/listenerTaste/tasteHints";
import {
    listArtistChoices,
    listGenreChoices,
} from "../src/services/listenerTaste/tastePickers";
import { previewTasteTracks } from "../src/services/listenerTaste/tastePreview";
import { applyTrackPreferenceSignalToTrackIds } from "../src/services/libraryTrackPreferences";

const url = process.env.INTEGRATION_DATABASE_URL;
const db = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && db ? describe : describe.skip;
const LIMIT = 10;

const seedListener = (id: string) =>
    prisma.user.create({ data: { id, username: id } });

async function seedPeer(id: string) {
    await prisma.federationPeer.create({
        data: { id, name: "Peer", direction: "CONSUMER", createdById: "alice" },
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
        const choices = { artistIds: ["favorite"], genres: ["dub"] };
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "favorite" }],
            genres: ["dub"],
        });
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

    it("lets listening history take over", async () => {
        await saveListeningPreferences("alice", {
            artists: [{ artistId: "favorite" }],
            genres: [],
        });
        const play = (count: number) =>
            prisma.play.createMany({
                data: Array.from({ length: count }, (_, index) => ({
                    userId: "alice",
                    trackId: `neutral-${index}-0`,
                })),
            });
        await play(10);
        await play(10);
        expect((await loadTasteHints("alice")).weight).toBeCloseTo(0.8);
        expect(favoriteIds(await favoritesRadio("alice"))).toEqual([]);
        await play(50);
        expect((await loadTasteHints("alice")).weight).toBe(0);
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
            artistIds: ["favorite"],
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
    describe("initial selection", testInitialSelection);
});
