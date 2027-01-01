import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import type { Request, Response } from "express";
import { handleGetRadio } from "../src/routes/library/radio";
import { buildMultiTrackRadio } from "../src/services/libraryRadioBuilder";
import { prisma } from "../src/utils/db";
import { storeArtistGenres } from "./genreWriters";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationDatabaseUrl && databaseName ? describe : describe.skip;
const FIXED_TIME = new Date("2026-12-01T00:00:00.000Z");

interface SongSeed {
    id: string;
    track?: Partial<Prisma.TrackCreateManyInput>;
    album?: Partial<Prisma.AlbumCreateManyInput>;
    artistGenres?: string[];
}

const HIGH = {
    analysisStatus: "completed",
    energy: 0.9,
    bpm: 130,
    valence: 0.9,
    arousal: 0.9,
    danceability: 0.9,
    acousticness: 0.9,
    instrumentalness: 0.9,
    keyScale: "major",
};
const LOW = {
    ...HIGH,
    energy: 0.2,
    bpm: 80,
    valence: 0.2,
    danceability: 0.1,
    acousticness: 0.1,
    instrumentalness: 0.1,
};
/** Matches the second arm of each two-arm mood only. */
const MIDDLE = {
    ...LOW,
    energy: 0.5,
    valence: 0.5,
    arousal: 0.3,
    keyScale: "minor",
};

/** Songs that no pool may contain, with the features of every pool. */
const HIDDEN_SONGS: SongSeed[] = [
    { id: "removed", track: { ...HIGH, removedAt: FIXED_TIME } },
    {
        id: "hidden-copy",
        track: {
            ...HIGH,
            origin: "FEDERATED",
            peerId: "peer",
            dedupOfTrackId: "high",
        },
    },
    { id: "catalog-only", track: HIGH, album: { location: "CATALOG" } },
].map((song) => ({
    ...song,
    track: { ...song.track, lastfmTags: ["dub"], moodTags: ["workout"] },
    album: { ...song.album, originalYear: 1995, genres: ["indie rock"] },
    artistGenres: ["techno", "slow_core"],
})) as SongSeed[];

const SAME_GENRE = Array.from(
    { length: 15 },
    (_unused, index) => `same-genre-${index}`,
);

const VISIBLE_SONGS: SongSeed[] = [
    { id: "high", track: HIGH },
    { id: "low", track: LOW },
    { id: "middle", track: MIDDLE },
    { id: "unfinished", track: { ...HIGH, analysisStatus: "pending" } },
    { id: "tagged", track: { lastfmTags: ["dub"] } },
    { id: "tag-is-longer", track: { lastfmTags: ["dubstep"] } },
    { id: "original-1995", album: { originalYear: 1995, year: 2020 } },
    { id: "year-1999", album: { year: 1999 } },
    { id: "year-2000", album: { year: 2000 } },
    {
        id: "workout-tag",
        track: { ...MIDDLE, arousal: 0.9, moodTags: ["workout"] },
    },
    { id: "workout-album", album: { genres: ["indie rock"] } },
    { id: "jazz-album", album: { genres: ["jazz"] } },
    { id: "workout-genre", artistGenres: ["Techno"] },
    { id: "source", artistGenres: ["Slow_Core"] },
    ...SAME_GENRE.map((id) => ({ id, artistGenres: ["slow_core"] })),
    { id: "wildcard-genre", artistGenres: ["SlowXCore"] },
    { id: "longer-genre", artistGenres: ["Slow_Core Revival"] },
    { id: "seed", artistGenres: ["lo_fi"] },
    { id: "seed-match", artistGenres: ["Deep Lo_Fi Beats"] },
    { id: "seed-wildcard", artistGenres: ["Deep LoXFi Beats"] },
];

async function seedSong(song: SongSeed): Promise<void> {
    const { id } = song;
    await prisma.artist.create({
        data: { id, mbid: `mbid-${id}`, name: id },
    });
    await prisma.album.createMany({
        data: {
            id,
            rgMbid: `rg-${id}`,
            artistId: id,
            title: id,
            primaryType: "Album",
            ...song.album,
        },
    });
    await prisma.track.createMany({
        data: {
            id,
            albumId: id,
            title: id,
            trackNo: 1,
            duration: 180,
            fileModified: FIXED_TIME,
            fileSize: 1_000,
            ...song.track,
        },
    });
    if (song.artistGenres) await storeArtistGenres(id, song.artistGenres);
}

async function seedLibrary(): Promise<void> {
    await prisma.user.create({ data: { id: "listener", username: "l" } });
    await prisma.federationPeer.create({
        data: {
            id: "peer",
            name: "peer",
            direction: "CONSUMER",
            scopes: [],
            createdById: "listener",
        },
    });
    for (const song of [...VISIBLE_SONGS, ...HIDDEN_SONGS]) {
        await seedSong(song);
    }
}

/**
 * Count the steps back in the stored sample order. The sampler follows that
 * order, so an unshuffled result steps back at most once, where it wraps. A
 * shuffle of 15 songs does so with a chance of about 1 in 40 million.
 */
async function stepsBack(ids: string[]): Promise<number> {
    const stored = await prisma.track.findMany({
        orderBy: { random: "asc" },
        select: { id: true },
    });
    const positions = ids.map((id) =>
        stored.findIndex((track) => track.id === id),
    );
    return positions.filter(
        (position, index) => index > 0 && position < positions[index - 1],
    ).length;
}

async function radio(type: string, value?: string, limit = 100) {
    const json = jest.fn();
    await handleGetRadio(
        {
            query: { type, value, limit: String(limit) },
            user: { id: "listener" },
        } as unknown as Request,
        { json } as unknown as Response,
    );
    const { tracks } = json.mock.calls[0][0] as { tracks: { id: string }[] };
    return tracks.map((track) => track.id);
}

describeWithPostgres("radio pool PostgreSQL behavior", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        if (!integrationDatabaseUrl || !databaseName) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationDatabaseUrl, databaseName);
        const runtimeDatabaseUrl = process.env.DATABASE_URL;
        if (!runtimeDatabaseUrl) {
            throw new Error("Integration database URL was not initialized");
        }
        await applyScaleMigrations(runtimeDatabaseUrl);
        await seedLibrary();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) {
            await dropScaleDatabase(admin, databaseName);
        }
    });

    it.each([
        ["mood", "high-energy", ["high"]],
        ["mood", "chill", ["low", "middle"]],
        ["mood", "happy", ["high"]],
        ["mood", "melancholy", ["low", "middle", "workout-tag"]],
        ["mood", "dance", ["high"]],
        ["mood", "acoustic", ["high"]],
        ["mood", "instrumental", ["high"]],
        ["mood", "dub", ["tagged"]],
        ["mood", "no-such-tag", []],
        ["decade", "1990", ["original-1995", "year-1999"]],
        ["decade", "2000", ["year-2000"]],
        [
            "workout",
            undefined,
            [
                "high",
                "tag-is-longer",
                "workout-album",
                "workout-genre",
                "workout-tag",
            ],
        ],
        ["all", undefined, VISIBLE_SONGS.map((song) => song.id).sort()],
    ])("selects every %s %s song once", async (type, value, expected) => {
        expect((await radio(type, value)).sort()).toEqual(expected);
    });

    it("starts a vibe queue with shuffled songs of the same genre", async () => {
        const queue = await radio("vibe", "source", SAME_GENRE.length);
        expect([...queue].sort()).toEqual([...SAME_GENRE].sort());
        await expect(stepsBack(queue)).resolves.toBeGreaterThan(1);
    });

    it("fills a vibe queue with every other song once, shuffled", async () => {
        const queue = await radio("vibe", "source");
        const filler = queue.slice(SAME_GENRE.length);
        await expect(stepsBack(filler)).resolves.toBeGreaterThan(1);
        expect([...filler].sort()).toEqual(
            VISIBLE_SONGS.map((song) => song.id)
                .filter((id) => id !== "source" && !SAME_GENRE.includes(id))
                .sort(),
        );
    });

    it("expands seeds by a literal part of an artist genre", async () => {
        const { trackIds } = await buildMultiTrackRadio(
            ["seed"],
            ["seed"],
            1,
            "listener",
        );
        expect(trackIds).toEqual(["seed-match"]);
    });
});
