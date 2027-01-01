import express from "express";
import type { AlbumLocation } from "@prisma/client";
import type { Client } from "pg";
import request from "supertest";
import subsonicRoutes from "../src/routes/subsonic";
import { lastFmService } from "../src/services/lastfm";
import { applyArtistEnrichmentFields } from "../src/services/metadata/artistEnrichmentFields";
import { applyMetadataOverrides } from "../src/services/metadataOverrideActions";
import { prisma } from "../src/utils/db";
import { enrichTrackMoodTags } from "../src/workers/trackMoodTags";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => {
        req.user = { id: "listener", username: "listener", role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => next(),
}));
jest.mock("../src/workers/queues", () => ({}));
jest.mock("../src/utils/redis", () => ({
    redisClient: { del: async () => 1 },
}));
jest.mock("../src/services/audioStreaming", () => ({}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;
const app = express();
app.use("/rest", subsonicRoutes);

/** More songs than one read of the library returns. */
const BULK_SONGS = 5_100;
/** The longest name that the catalog accepts. Lowercase makes it longer. */
const LONGEST_GENRE = `İ${"x".repeat(99)}`;

interface AlbumSeed {
    id: string;
    songs: number;
    location?: AlbumLocation;
    removed?: boolean;
    /** Library song that the songs of this peer album repeat. */
    copyOf?: string;
    isPeer?: boolean;
}

interface ArtistSeed {
    /** Genres as the metadata services return them. */
    found?: string[];
    /** Genres as an administrator edits them. */
    edited?: string[];
    albums: AlbumSeed[];
}

const ARTISTS: Record<string, ArtistSeed> = {
    Alpha: {
        found: ["Hip-Hop", "100% Electronica"],
        albums: [
            { id: "alpha-1", songs: 3 },
            { id: "alpha-2", songs: 2 },
        ],
    },
    Beta: {
        found: ["Hip-Hop", "日本のロック", "Русский рок"],
        albums: [{ id: "beta-1", songs: 4 }],
    },
    Gamma: {
        found: ["Lo_Fi"],
        edited: ["hip-hop ", "русский рок", "Indie", "ΡΟΚΣ", "Alpha"],
        albums: [{ id: "gamma-1", songs: 2 }],
    },
    Near: {
        found: [
            "Trip Hip-Hop",
            "Lo-Fi",
            "100x Electronica",
            "İndie",
            LONGEST_GENRE,
        ],
        albums: [{ id: "near-1", songs: 1 }],
    },
    Hidden: {
        found: ["Hip-Hop", "Hidden Genre"],
        albums: [
            { id: "hidden-discover", songs: 2, location: "DISCOVER" },
            { id: "hidden-removed", songs: 2, removed: true },
        ],
    },
    Peer: {
        found: ["Hip-Hop", "Peer Genre", "chanson été"],
        albums: [
            {
                id: "peer-own",
                songs: 3,
                location: "FEDERATED",
                isPeer: true,
            },
            {
                id: "peer-copy",
                songs: 1,
                location: "FEDERATED",
                isPeer: true,
                copyOf: "alpha-1-1",
            },
        ],
    },
    Many: {
        found: ["Bulk"],
        albums: [{ id: "bulk-1", songs: BULK_SONGS }],
    },
};

const EXPECTED_GENRES = [
    { value: "100% Electronica", songCount: 5, albumCount: 2 },
    { value: "100x Electronica", songCount: 1, albumCount: 1 },
    { value: "ambient", songCount: 2, albumCount: 2 },
    { value: "Bulk", songCount: BULK_SONGS, albumCount: 1 },
    { value: "chanson été", songCount: 4, albumCount: 2 },
    { value: "Hip-Hop", songCount: 14, albumCount: 5 },
    { value: "Indie", songCount: 3, albumCount: 2 },
    { value: "\u212a-Pop", songCount: 1, albumCount: 1 },
    { value: LONGEST_GENRE, songCount: 1, albumCount: 1 },
    { value: "Lo_Fi", songCount: 2, albumCount: 1 },
    { value: "Lo-Fi", songCount: 1, albumCount: 1 },
    { value: "Peer Genre", songCount: 3, albumCount: 1 },
    { value: "Trip Hip-Hop", songCount: 1, albumCount: 1 },
    { value: "ΡΟΚΣ", songCount: 2, albumCount: 1 },
    { value: "Русский рок", songCount: 6, albumCount: 2 },
    { value: "Шансон", songCount: 1, albumCount: 1 },
    { value: "日本のロック", songCount: 4, albumCount: 1 },
];

async function seedAlbum(artistId: string, album: AlbumSeed): Promise<void> {
    await prisma.album.create({
        data: {
            id: album.id,
            rgMbid: `${album.id}-mbid`,
            artistId,
            title: album.id,
            primaryType: "Album",
            location: album.location ?? "LIBRARY",
        },
    });
    await prisma.track.createMany({
        data: Array.from({ length: album.songs }, (_, index) => ({
            id: `${album.id}-${index + 1}`,
            albumId: album.id,
            title: `${album.id}-${index + 1}`,
            trackNo: index + 1,
            duration: 100,
            fileModified: new Date(0),
            fileSize: 1_000,
            removedAt: album.removed ? new Date(0) : null,
            dedupOfTrackId: album.copyOf,
            ...(album.isPeer && {
                origin: "FEDERATED" as const,
                peerId: "peer",
                remoteId: `${album.id}-${index + 1}`,
            }),
        })),
    });
}

async function seedArtist(name: string, seed: ArtistSeed): Promise<void> {
    await prisma.artist.create({
        data: {
            id: name,
            mbid: `${name}-mbid`,
            name,
            normalizedName: name.toLowerCase(),
        },
    });
    for (const album of seed.albums) await seedAlbum(name, album);
    await applyArtistEnrichmentFields(name, {
        confidence: 1,
        genres: seed.found,
    });
    if (!seed.edited) return;
    await applyMetadataOverrides(
        { type: "artist", id: name },
        { genres: seed.edited },
        { genres: { target: "userGenres" } },
    );
}

/** Store the tags of one song the way the enrichment worker does. */
async function tagSong(id: string, tags: string[]): Promise<void> {
    jest.spyOn(lastFmService, "getTrackInfo").mockResolvedValueOnce({
        toptags: { tag: tags.map((name) => ({ name })) },
    });
    const track = await prisma.track.findUniqueOrThrow({
        where: { id },
        include: {
            album: { include: { artist: { select: { name: true } } } },
        },
    });
    await enrichTrackMoodTags(track);
}

async function seedLibrary(): Promise<void> {
    await prisma.user.create({
        data: { id: "listener", username: "listener" },
    });
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "Peer",
            direction: "CONSUMER",
            createdById: "listener",
        },
    });
    for (const [name, seed] of Object.entries(ARTISTS)) {
        await seedArtist(name, seed);
    }
    await tagSong("alpha-1-1", ["Ambient"]);
    await tagSong("near-1-1", ["Ambient"]);
    await tagSong("alpha-1-2", ["no mood at all"]);
    // The analyzer and the peer sync, which are not part of this suite, write
    // this column.
    await prisma.track.update({
        where: { id: "near-1-1" },
        data: { essentiaGenres: ["Chanson Été", "Шансон", "\u212a-Pop"] },
    });
}

async function callRest(method: string, query: Record<string, unknown> = {}) {
    const response = await request(app)
        .get(`/rest/${method}`)
        .query({ f: "json", ...query })
        .expect(200);
    const body = response.body["subsonic-response"];
    expect(body.status).toBe("ok");
    return body;
}

async function songPage(genre: string, count: number, offset: number) {
    const body = await callRest("getSongsByGenre", { genre, count, offset });
    return body.songsByGenre.song.map((song: { id: string }) => song.id);
}

async function albumPage(genre: string, size: number, offset: number) {
    const query = { type: "byGenre", genre, size, offset };
    const { albumList2 } = await callRest("getAlbumList2", query);
    return albumList2.album.map((album: { id: string }) => album.id);
}

/** Follow the pages to the first empty one. */
async function readAll(
    page: (size: number, offset: number) => Promise<string[]>,
    size: number,
): Promise<string[]> {
    const found: string[] = [];
    for (;;) {
        const ids = await page(size, found.length);
        if (ids.length === 0) return found;
        found.push(...ids);
    }
}

let clockOffset = 0;

/** Move the clock past the lifetime of everything that was computed. */
function expireGenreCaches(): void {
    clockOffset += 2 * 60 * 1000;
}

/** Recreate the database of this run with another character locale. */
async function createWithLocale(admin: Client, ctype: string): Promise<void> {
    if (!databaseName) throw new Error("Missing integration database name");
    await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    await admin.query(
        `CREATE DATABASE "${databaseName}" TEMPLATE template0 LC_CTYPE '${ctype}'`,
    );
}

// The All-in-One image and some PostgreSQL operators create the database with
// the C locale, where LOWER changes only ASCII letters.
describeWithPostgres.each(["en_US.utf8", "C"])(
    "Subsonic genres (%s)",
    (ctype) => {
        let admin: Client | undefined;
        beforeAll(async () => {
            const now = Date.now.bind(Date);
            jest.spyOn(Date, "now").mockImplementation(
                () => now() + clockOffset,
            );
            // The lists of the other locale must not answer for this one.
            expireGenreCaches();
            const url = process.env.DATABASE_URL;
            if (!integrationUrl || !databaseName || !url)
                throw new Error("Missing PostgreSQL integration environment");
            admin = await createScaleDatabase(integrationUrl, databaseName);
            await createWithLocale(admin, ctype);
            await applyScaleMigrations(url);
            await seedLibrary();
        });
        afterAll(async () => {
            jest.restoreAllMocks();
            await prisma.$disconnect();
            if (admin && databaseName)
                await dropScaleDatabase(admin, databaseName);
        });

        it("lists the stored genres of visible songs with their counts", async () => {
            const { genres } = await callRest("getGenres");

            expect(genres.genre).toHaveLength(EXPECTED_GENRES.length);
            expect(genres.genre).toEqual(
                expect.arrayContaining(EXPECTED_GENRES),
            );
        });

        it.each(EXPECTED_GENRES)(
            "pages through the songs and albums of $value once each",
            async ({ value, songCount, albumCount }) => {
                const songs = await readAll(
                    (size, offset) => songPage(value, size, offset),
                    songCount > 100 ? 500 : 2,
                );
                const albums = await readAll(
                    (size, offset) => albumPage(value, size, offset),
                    2,
                );

                expect(songs).toHaveLength(songCount);
                expect(new Set(songs).size).toBe(songCount);
                expect(albums).toHaveLength(albumCount);
                expect(new Set(albums).size).toBe(albumCount);
            },
        );

        it("finds a genre in any case and with spaces around it", async () => {
            const songs = await songPage("Hip-Hop", 50, 0);

            expect(await songPage(" hIP-hop ", 50, 0)).toEqual(songs);
            expect(await albumPage("HIP-HOP", 50, 0)).toEqual([
                "al-alpha-1",
                "al-alpha-2",
                "al-beta-1",
                "al-gamma-1",
                "al-peer-own",
            ]);
            expect(await albumPage("РУССКИЙ РОК", 50, 0)).toEqual([
                "al-beta-1",
                "al-gamma-1",
            ]);
            expect(await albumPage("ροκς", 50, 0)).toEqual(["al-gamma-1"]);
            expect(await songPage("İndie".toLowerCase(), 50, 0)).toHaveLength(
                3,
            );
        });

        it("finds the longest name in lower case", async () => {
            const genre = LONGEST_GENRE.toLowerCase();

            expect(await songPage(genre, 50, 0)).toEqual(["tr-near-1-1"]);
            expect(await songPage(`${genre}x`, 50, 0)).toEqual([]);
        });

        it("finds song tags with capital letters outside ASCII", async () => {
            expect(await songPage("chanson ÉTÉ", 50, 0)).toContain(
                "tr-near-1-1",
            );
            expect(await songPage("K-POP", 50, 0)).toEqual(["tr-near-1-1"]);
            expect(await songPage("ШАНСОН", 50, 0)).toEqual(["tr-near-1-1"]);
        });

        it("sends the genre name as element text in XML", async () => {
            const response = await request(app)
                .get("/rest/getGenres")
                .expect(200);

            expect(response.text).toContain(
                '<genre songCount="5" albumCount="2">100% Electronica</genre>',
            );
        });

        it("reports a failed read as a protocol error", async () => {
            expireGenreCaches();
            jest.spyOn(prisma.track, "findMany").mockRejectedValueOnce(
                new Error("read failed"),
            );
            const response = await request(app)
                .get("/rest/getGenres")
                .query({ f: "json" });

            expect(response.body["subsonic-response"]).toMatchObject({
                status: "failed",
                error: { code: 0, message: "Failed to fetch genres" },
            });
        });

        it.each([
            "100_ Electronica",
            "%",
            "Lo%Fi",
            "Hip",
            "_no_mood_tags",
            "\\",
        ])("does not read %s as a pattern, a part or a mark", async (genre) => {
            expect(await songPage(genre, 50, 0)).toEqual([]);
            expect(await albumPage(genre, 50, 0)).toEqual([]);
        });

        it("returns an empty page for any offset past the end", async () => {
            for (const offset of ["14", "9007199254740992", "9".repeat(310)]) {
                const query = { genre: "Hip-Hop", offset };
                const songs = await callRest("getSongsByGenre", query);
                const albums = await callRest("getAlbumList2", {
                    ...query,
                    type: "byGenre",
                });

                expect(songs.songsByGenre.song).toEqual([]);
                expect(albums.albumList2.album).toEqual([]);
            }
        });

        it("computes a genre once for its pages and for simultaneous requests", async () => {
            expireGenreCaches();
            const reads = jest.spyOn(prisma.artist, "findMany");

            const [page, same] = await Promise.all([
                songPage("Hip-Hop", 5, 0),
                songPage("HIP-HOP", 5, 0),
            ]);
            expect(same).toEqual(page);
            await songPage("hip-hop", 5, 5);
            expect(reads).toHaveBeenCalledTimes(1);

            await Promise.all([
                albumPage("Hip-Hop", 2, 0),
                albumPage("Hip-Hop", 2, 2),
            ]);
            await albumPage("Hip-Hop", 2, 4);
            expect(reads).toHaveBeenCalledTimes(2);

            await Promise.all([callRest("getGenres"), callRest("getGenres")]);
            await callRest("getGenres");
            expect(reads).toHaveBeenCalledTimes(3);
            reads.mockRestore();
        });

        it("starts no further read after a failed one, and then recovers", async () => {
            expireGenreCaches();
            const tagSearch = jest.spyOn(prisma, "$queryRaw");
            jest.spyOn(prisma.artist, "findMany").mockRejectedValueOnce(
                new Error("read failed"),
            );
            const response = await request(app)
                .get("/rest/getSongsByGenre")
                .query({ f: "json", genre: "Hip-Hop" });

            expect(response.body["subsonic-response"].status).toBe("failed");
            expect(tagSearch).not.toHaveBeenCalled();
            expect(await songPage("Hip-Hop", 50, 0)).toHaveLength(14);
            expect(tagSearch).toHaveBeenCalledTimes(1);
            tagSearch.mockRestore();
        });

        it("hides a song that was removed after the order was computed", async () => {
            const songs = await songPage("Trip Hip-Hop", 5, 0);
            const albums = await albumPage("Trip Hip-Hop", 5, 0);
            expect([songs, albums]).toEqual([["tr-near-1-1"], ["al-near-1"]]);
            const before = await songPage("Peer Genre", 3, 0);
            const removed = [before[1].slice("tr-".length), "near-1-1"];
            const setRemoved = (removedAt: Date | null) =>
                prisma.track.updateMany({
                    where: { id: { in: removed } },
                    data: { removedAt },
                });

            await setRemoved(new Date());
            try {
                expect(await songPage("Peer Genre", 2, 1)).toEqual([before[2]]);
                expect(await songPage("Trip Hip-Hop", 5, 0)).toEqual([]);
                expect(await albumPage("Trip Hip-Hop", 5, 0)).toEqual([]);
                expireGenreCaches();
                expect(await songPage("Peer Genre", 2, 0)).toEqual([
                    before[0],
                    before[2],
                ]);
            } finally {
                await setRemoved(null);
                expireGenreCaches();
            }
        });

        it("leaves out hidden songs and copies", async () => {
            expect(await songPage("Hidden Genre", 50, 0)).toEqual([]);
            expect(await albumPage("Hidden Genre", 50, 0)).toEqual([]);
            expect((await songPage("Peer Genre", 50, 0)).sort()).toEqual([
                "tr-peer-own-1",
                "tr-peer-own-2",
                "tr-peer-own-3",
            ]);
        });
    },
);
