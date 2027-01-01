import type { Client } from "pg";
import type { Prisma } from "@prisma/client";
import express from "express";
import request from "supertest";
import { handleGetRandomSongs } from "../src/routes/subsonic/albumSongLists";
import { buildMultiTrackRadio } from "../src/services/libraryRadioBuilder";
import { loadScalarRadioCandidatePool } from "../src/services/libraryRadioCache";
import { programmaticPlaylistService as mixes } from "../src/services/programmaticPlaylists";
import {
    findTracksByGenrePatterns,
    RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX,
} from "../src/services/programmaticPlaylists/shared";
import { prisma } from "../src/utils/db";
import { storeArtistGenres, tagSong } from "./genreWriters";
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
/** More songs than the largest pool, so a cut by id never reaches the rest. */
const EARLY_SONGS = 5_100;
const LATE_SONGS = 1_500;
const SAMPLE_RUNS = 10;

/** Each song gets one of these, so that every mix has more matches than its pool. */
const BRIGHT = {
    energy: 0.9,
    bpm: 128,
    valence: 0.9,
    arousal: 0.9,
    danceability: 0.9,
    acousticness: 0.1,
    instrumentalness: 0.1,
    keyScale: "major",
    moodTags: ["energetic"],
};
const DARK = { ...BRIGHT, bpm: 134, keyScale: "minor" };
const CALM = {
    energy: 0.4,
    bpm: 90,
    valence: 0.3,
    arousal: 0.3,
    danceability: 0.3,
    acousticness: 0.8,
    instrumentalness: 0.8,
    keyScale: "minor",
    moodTags: [],
};
const PROFILES = [BRIGHT, DARK, CALM];
const KEYS = ["C", "G", "D", "A", "E", "B", "F#", "Db", "Ab", "Eb", "Bb", "F"];

const isLate = (id: string) => id.startsWith("z-");

function songRows(
    prefix: "a" | "z",
    count: number,
    artists: number,
): Prisma.TrackCreateManyInput[] {
    return Array.from({ length: count }, (_unused, index) => ({
        id: `${prefix}-${String(index).padStart(5, "0")}`,
        albumId: `${prefix}-artist-${index % artists}`,
        title: `${prefix} ${index}`,
        trackNo: index,
        duration: 180,
        fileModified: FIXED_TIME,
        fileSize: 1_000,
        analysisStatus: "completed",
        key: KEYS[index % KEYS.length],
        lastfmTags: ["everywhere"],
        ...PROFILES[index % PROFILES.length],
    }));
}

async function seedArtists(prefix: "a" | "z", count: number): Promise<void> {
    const ids = Array.from(
        { length: count },
        (_unused, index) => `${prefix}-artist-${index}`,
    );
    await prisma.artist.createMany({
        data: ids.map((id) => ({ id, mbid: `mbid-${id}`, name: id })),
    });
    await prisma.album.createMany({
        data: ids.map((id) => ({
            id,
            rgMbid: `rg-${id}`,
            artistId: id,
            title: id,
            primaryType: "Album",
            year: prefix === "a" ? 1990 : 2020,
            genres: ["Ambient House"],
        })),
    });
}

/** Tag the same songs of both groups. */
async function tagBothGroups(tag: string, perGroup: number): Promise<void> {
    for (const prefix of ["a", "z"]) {
        for (let index = 0; index < perGroup; index += 1) {
            await tagSong(`${prefix}-${String(index).padStart(5, "0")}`, [tag]);
        }
    }
}

/** A song without analysis, genres or other songs of its artist. */
async function seedLonelySeed(): Promise<void> {
    const id = "lonely";
    await prisma.artist.create({ data: { id, mbid: id, name: id } });
    await prisma.album.create({
        data: {
            id,
            rgMbid: id,
            artistId: id,
            title: id,
            primaryType: "Album",
        },
    });
    await prisma.track.create({
        data: {
            id,
            albumId: id,
            title: id,
            trackNo: 1,
            duration: 180,
            fileModified: FIXED_TIME,
            fileSize: 1_000,
        },
    });
}

async function seedLibrary(): Promise<void> {
    await prisma.user.createMany({
        data: ["listener", "other"].map((id) => ({ id, username: id })),
    });
    await seedArtists("a", 10);
    await seedArtists("z", 3);
    await seedLonelySeed();
    await prisma.track.createMany({ data: songRows("a", EARLY_SONGS, 10) });
    await prisma.track.createMany({ data: songRows("z", LATE_SONGS, 3) });
    // Party and Focus read these. No mix reads the tag.
    const artists = await prisma.artist.findMany({
        where: { id: { not: "lonely" } },
    });
    for (const { id } of artists) {
        await storeArtistGenres(id, ["disco", "techno", "ambient"]);
    }
    await tagBothGroups("dreamy shoegaze", 60);
}

const app = express();
app.use((req, _res, next) => {
    req.user = { id: "listener", username: "listener", role: "user" };
    next();
});
app.get("/rest/getRandomSongs", handleGetRandomSongs);

async function randomSongs(query: Record<string, string>): Promise<string[]> {
    const response = await request(app)
        .get("/rest/getRandomSongs")
        .query({ f: "json", ...query })
        .expect(200);
    const body = response.body["subsonic-response"];
    expect(body.status).toBe("ok");
    return body.randomSongs.song.map((song: { id: string }) =>
        song.id.replace(/^tr-/, ""),
    );
}

type MixRun = (day: string) => Promise<{ trackIds: string[] } | null>;

/** Mixes that take a day, and give the same songs for the whole day. */
const DAILY_MIXES: [string, MixRun][] = [
    ["key journey", (day) => mixes.generateKeyJourney("listener", day)],
    ["rediscover", (day) => mixes.generateRediscoverMix("listener", day)],
    ["party", (day) => mixes.generatePartyMix("listener", day)],
    ["chill", (day) => mixes.generateChillMix("listener", day)],
    ["workout", (day) => mixes.generateWorkoutMix("listener", day)],
    ["focus", (day) => mixes.generateFocusMix("listener", day)],
    ["high energy", (day) => mixes.generateHighEnergyMix("listener", day)],
    ["late night", (day) => mixes.generateLateNightMix("listener", day)],
    ["happy", (day) => mixes.generateHappyMix("listener", day)],
    ["melancholy", (day) => mixes.generateMelancholyMix("listener", day)],
    ["dance floor", (day) => mixes.generateDanceFloorMix("listener", day)],
    ["acoustic", (day) => mixes.generateAcousticMix("listener", day)],
    ["instrumental", (day) => mixes.generateInstrumentalMix("listener", day)],
    ["road trip", (day) => mixes.generateRoadTripMix("listener", day)],
    ["coffee shop", (day) => mixes.generateCoffeeShopVibes("listener", day)],
    [
        "mood tag",
        (day) =>
            mixes.generateMoodTagMix("listener", day, "everywhere", "", ""),
    ],
];

/** Mixes that pick new songs each time they are generated. */
const UNSEEDED_MIXES: [string, MixRun][] = [
    ["deep cuts", (day) => mixes.generateDeepCuts("listener", day)],
    ["tempo flow", (day) => mixes.generateTempoFlow("listener", day)],
    ["vocal detox", (day) => mixes.generateVocalDetox("listener", day)],
    ["minor key", (day) => mixes.generateMinorKeyMix("listener", day)],
    ["sunday", (day) => mixes.generateSundayMix("listener", day)],
    ["monday", (day) => mixes.generateMondayMix("listener", day)],
    ["friday", (day) => mixes.generateFridayMix("listener", day)],
    ["villain era", (day) => mixes.generateVillainEra("listener", day)],
    ["unhinged", (day) => mixes.generateUnhinged("listener", day)],
    [
        "mood on demand",
        () => mixes.generateMoodOnDemand("listener", { energy: { min: 0.5 } }),
    ],
];

const days = Array.from(
    { length: SAMPLE_RUNS },
    (_unused, index) => `2026-12-${index + 10}`,
);

/** The songs of one mix for each day. A missing mix fails the test. */
async function songsOf(run: MixRun, mixDays: string[]): Promise<string[]> {
    const songs: string[] = [];
    for (const day of mixDays) {
        const mix = await run(day);
        expect(mix).not.toBeNull();
        expect(new Set(mix!.trackIds).size).toBe(mix!.trackIds.length);
        songs.push(...mix!.trackIds);
    }
    return songs;
}

/** How many tenths of the stored random key these songs come from. */
async function tenthsOfSampleKey(ids: string[]): Promise<number> {
    const songs = await prisma.track.findMany({
        where: { id: { in: ids } },
        select: { random: true },
    });
    return new Set(songs.map(({ random }) => Math.floor(random * 10))).size;
}

describeWithPostgres("random pools in a library larger than the pool", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        if (!integrationDatabaseUrl || !databaseName) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationDatabaseUrl, databaseName);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedLibrary();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    describe("Subsonic getRandomSongs", () => {
        it("reaches songs behind the first 5,000 ids", async () => {
            const songs = await randomSongs({ size: "50" });
            expect(new Set(songs).size).toBe(50);
            expect(songs.some(isLate)).toBe(true);
            expect(songs.every(isLate)).toBe(false);
        });

        it.each([
            ["no filter", { size: "500" }, 500],
            ["a genre", { size: "100", genre: "DREAMY Shoegaze" }, 100],
            ["years", { size: "500", fromYear: "2015", toYear: "2025" }, 500],
            [
                "a genre and years",
                {
                    size: "60",
                    genre: "dreamy shoegaze",
                    fromYear: "2015",
                    toYear: "2025",
                },
                60,
            ],
            ["an unknown genre", { size: "50", genre: "no such genre" }, 0],
            ["part of a genre", { size: "50", genre: "shoegaze" }, 0],
            ["too few matches", { size: "500", genre: "dreamy shoegaze" }, 120],
        ])("fills the requested size with %s", async (_name, query, count) => {
            const songs = await randomSongs(query);
            expect(new Set(songs).size).toBe(count);
            expect(songs).toHaveLength(count);
            if ("fromYear" in query) expect(songs.every(isLate)).toBe(true);
            if ("genre" in query) {
                expect(songs.every((id) => Number(id.slice(2)) < 60)).toBe(
                    true,
                );
            }
        });
    });

    describe("playlist radio", () => {
        it("scores songs behind the first 4,000 ids", async () => {
            const pool = await loadScalarRadioCandidatePool();
            expect(pool).toHaveLength(4_000);
            expect(pool.some(({ id }) => isLate(id))).toBe(true);
            const more = [
                ...(await loadScalarRadioCandidatePool()),
                ...(await loadScalarRadioCandidatePool()),
            ];
            const reached = new Set([...pool, ...more].map(({ id }) => id));
            expect(reached.size).toBeGreaterThan(4_000);

            const seeds = ["a-00000"];
            const { trackIds } = await buildMultiTrackRadio(
                seeds,
                seeds,
                50,
                "listener",
            );
            expect(trackIds).toHaveLength(50);
            expect(trackIds.some(isLate)).toBe(true);
        });
    });

    it("fills radio at random when nothing matches the seeds", async () => {
        const radio = async () =>
            (await buildMultiTrackRadio(["lonely"], ["lonely"], 50, "listener"))
                .trackIds;
        const first = await radio();
        expect(new Set(first).size).toBe(50);
        expect(first).not.toContain("lonely");
        // Two starts can hit the same songs, with a chance of 1 in 3,000.
        const more = [...(await radio()), ...(await radio())];
        expect(new Set([...first, ...more]).size).toBeGreaterThan(50);
        expect([...first, ...more].some(isLate)).toBe(true);
    });

    describe.each(["standard", "enhanced"])("mixes, %s analysis", (mode) => {
        beforeAll(async () => {
            jest.spyOn(Date.prototype, "getDay").mockReturnValue(1);
            if (mode === "standard") return;
            const analysis = {
                analysisMode: "enhanced",
                analysisVersion: RELIABLE_ENHANCED_ANALYSIS_VERSION_PREFIX,
            };
            await prisma.track.updateMany({
                where: { energy: { gte: 0.5 } },
                data: {
                    ...analysis,
                    moodHappy: 0.9,
                    moodSad: 0.1,
                    moodRelaxed: 0.1,
                    moodAggressive: 0.5,
                },
            });
            await prisma.track.updateMany({
                where: { energy: { lt: 0.5 } },
                data: {
                    ...analysis,
                    moodHappy: 0.1,
                    moodSad: 0.9,
                    moodRelaxed: 0.9,
                    moodAggressive: 0.1,
                },
            });
        });

        afterAll(() => {
            jest.restoreAllMocks();
        });

        it.each([
            ...DAILY_MIXES.map(([name, run]) => [name, run, days, 3] as const),
            ...UNSEEDED_MIXES.map(
                ([name, run]) =>
                    [name, run, days.map(() => days[0]), 2] as const,
            ),
        ])(
            "%s draws from the whole library",
            async (_name, run, mixDays, tenthsOfOnePool) => {
                const songs = await songsOf(run, mixDays);
                expect(songs.some(isLate)).toBe(true);
                expect(songs.every(isLate)).toBe(false);
                // Ten pools with the same start would stay in one narrow
                // part of the key. Rediscover has the widest pool.
                expect(await tenthsOfSampleKey(songs)).toBeGreaterThan(
                    tenthsOfOnePool,
                );
            },
        );

        it.each(UNSEEDED_MIXES)(
            "%s picks other songs each time",
            async (_name, run) => {
                const first = await run("2026-12-10");
                const second = await run("2026-12-10");
                expect(second!.trackIds.sort()).not.toEqual(
                    first!.trackIds.sort(),
                );
            },
        );

        it.each(DAILY_MIXES)(
            "%s stays the same for the day and changes the next",
            async (_name, run) => {
                const first = await run("2026-12-10");
                expect((await run("2026-12-10"))!.trackIds).toEqual(
                    first!.trackIds,
                );
                const nextDay = await run("2026-12-11");
                expect(nextDay!.trackIds.sort()).not.toEqual(
                    first!.trackIds.sort(),
                );
            },
        );
    });

    it.each(["everywhere", "ambient house"])(
        "finds %s songs by genre from the whole library",
        async (genre) => {
            const songs = await findTracksByGenrePatterns([genre], 100, "day");
            const ids = songs.map((song) => song.id);
            expect(new Set(ids).size).toBe(100);
            expect(ids.some(isLate)).toBe(true);
            await expect(
                findTracksByGenrePatterns([genre], 100, "day"),
            ).resolves.toEqual(songs);
        },
    );

    it("leaves catalog songs out of the scan by album genre", async () => {
        const inCatalog = (location: "CATALOG" | "LIBRARY") =>
            prisma.album.update({
                where: { id: "a-artist-0" },
                data: { location },
            });
        await inCatalog("CATALOG");
        try {
            const songs = await findTracksByGenrePatterns(
                ["ambient house"],
                EARLY_SONGS + LATE_SONGS,
                "day",
            );
            expect(songs).toHaveLength(EARLY_SONGS - 510 + LATE_SONGS);
        } finally {
            await inCatalog("LIBRARY");
        }
    });

    it("finds every song by album genre once when the scan wraps", async () => {
        const songs = await findTracksByGenrePatterns(
            ["ambient house"],
            EARLY_SONGS + LATE_SONGS + 1,
            "day",
        );
        expect(new Set(songs.map((song) => song.id)).size).toBe(
            EARLY_SONGS + LATE_SONGS,
        );
        expect(songs).toHaveLength(EARLY_SONGS + LATE_SONGS);
    });

    it("counts only the plays of the listener in Deep Cuts", async () => {
        const everySong = await prisma.track.findMany({ select: { id: true } });
        const plays = (userId: string, songs: { id: string }[]) =>
            songs.flatMap(({ id }) =>
                Array.from({ length: 4 }, () => ({ userId, trackId: id })),
            );
        await prisma.play.createMany({ data: plays("other", everySong) });
        const playedByListener = everySong.filter(({ id }) => !isLate(id));
        const playedOnce = everySong.filter(
            ({ id }) => isLate(id) && Number(id.slice(2)) < LATE_SONGS / 2,
        );
        await prisma.play.createMany({
            data: playedOnce.map(({ id }) => ({
                userId: "listener",
                trackId: id,
            })),
        });
        await prisma.play.createMany({
            data: plays("listener", playedByListener),
        });

        const mix = await mixes.generateDeepCuts("listener", "2026-12-10");
        expect(mix?.trackIds).toHaveLength(18);
        // Only the songs that the listener never played, and not those with
        // one play, which the "few plays" fallback would also return.
        const neverPlayed = (id: string) =>
            isLate(id) && Number(id.slice(2)) >= LATE_SONGS / 2;
        expect(mix!.trackIds.every(neverPlayed)).toBe(true);
        await expect(
            mixes.generateDeepCuts("other", "2026-12-10"),
        ).resolves.toBeNull();

        // One more play of every late song leads to the "few plays" fallback.
        await prisma.play.createMany({
            data: everySong
                .filter(({ id }) => isLate(id))
                .map(({ id }) => ({ userId: "listener", trackId: id })),
        });
        const fewPlays = await mixes.generateDeepCuts("listener", "2026-12-10");
        expect(fewPlays!.trackIds.every(isLate)).toBe(true);
    });
});
