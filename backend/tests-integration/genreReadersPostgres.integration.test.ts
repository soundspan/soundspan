import express from "express";
import type { AlbumLocation } from "@prisma/client";
import type { Client } from "pg";
import request from "supertest";
import recommendationRoutes from "../src/routes/recommendations";
import searchRoutes from "../src/routes/search";
import { handleGetSimilarSongs2 } from "../src/routes/subsonic/discovery";
import {
    getMetadataGapSummary,
    listMetadataGap,
} from "../src/services/libraryHealthDashboard/metadataGaps";
import { selectLibraryRadioStationTracks } from "../src/services/libraryRadioStationSelection";
import { programmaticPlaylistService as mixes } from "../src/services/programmaticPlaylists";
import { prisma } from "../src/utils/db";
import { NOT_FOUND_TAG } from "../src/utils/moodTagMarkers";
import { editArtistGenres, storeArtistGenres, tagSong } from "./genreWriters";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/middleware/auth", () => {
    const signIn = (
        req: express.Request,
        _res: express.Response,
        next: express.NextFunction,
    ) => {
        req.user = { id: "listener", username: "listener", role: "user" };
        next();
    };
    return { requireAuth: signIn, requireAuthOrToken: signIn };
});
jest.mock("../src/workers/queues", () => ({}));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;

const app = express();
app.use("/search", searchRoutes);
app.use("/recommendations", recommendationRoutes);
app.get(
    "/rest/getSimilarSongs2",
    (req, _res, next) => {
        req.user = { id: "listener", username: "listener", role: "user" };
        next();
    },
    handleGetSimilarSongs2,
);

interface ArtistSeed {
    /** Genres as the metadata services return them. */
    found?: string[];
    /** Genres as an administrator edits them. */
    edited?: string[];
    /** Tags that Last.fm returns for the first song. */
    firstSongTags?: string[];
    songs: number;
    location?: AlbumLocation;
    removed?: boolean;
}

/** Each artist has one album with its own id, and songs `<id>-1`, `<id>-2`. */
const ARTISTS: Record<string, ArtistSeed> = {
    source: { found: ["Shoe_Gaze"], songs: 2 },
    stored: { found: ["shoe_gaze", "House"], songs: 2 },
    edited: { edited: [" SHOE_GAZE "], songs: 2 },
    tagged: { songs: 2, firstSongTags: ["Dreamy Pop"] },
    dreamer: { found: ["dreamy pop"], songs: 1 },
    wildcard: { found: ["ShoeXGaze"], songs: 1 },
    longer: { found: ["Shoe_Gaze Revival"], songs: 1 },
    discover: { found: ["shoe_gaze"], songs: 1, location: "DISCOVER" },
    bare: { songs: 2, firstSongTags: ["nothing that fits"] },
    blank: { edited: [" ", NOT_FOUND_TAG], songs: 1 },
    removed: { found: ["shoe_gaze"], songs: 1, removed: true },
    catalog: { found: ["shoe_gaze"], songs: 1, location: "CATALOG" },
    filler: { found: ["Filler Beat"], songs: 20 },
};
const SHOE_GAZE_SONGS = [
    "discover-1",
    "edited-1",
    "edited-2",
    "source-1",
    "source-2",
    "stored-1",
    "stored-2",
];

async function seedArtist(id: string, seed: ArtistSeed): Promise<void> {
    await prisma.artist.create({ data: { id, mbid: `mbid-${id}`, name: id } });
    await prisma.album.create({
        data: {
            id,
            rgMbid: `rg-${id}`,
            artistId: id,
            title: id,
            primaryType: "Album",
            location: seed.location ?? "LIBRARY",
        },
    });
    await prisma.track.createMany({
        data: Array.from({ length: seed.songs }, (_, index) => ({
            id: `${id}-${index + 1}`,
            albumId: id,
            title: `Needle ${id} ${index + 1}`,
            trackNo: index + 1,
            duration: 100,
            fileModified: new Date(0),
            fileSize: 1_000,
            removedAt: seed.removed ? new Date(0) : null,
        })),
    });
    if (seed.found) await storeArtistGenres(id, seed.found);
    if (seed.edited) await editArtistGenres(id, seed.edited);
    if (seed.firstSongTags) await tagSong(`${id}-1`, seed.firstSongTags);
}

const sortedIds = (rows: { id: string }[]) => rows.map(({ id }) => id).sort();

async function similarSongs(id: string): Promise<string[]> {
    const response = await request(app)
        .get("/rest/getSimilarSongs2")
        .query({ f: "json", id: `tr-${id}`, count: 10 })
        .expect(200);
    const body = response.body["subsonic-response"];
    expect(body.status).toBe("ok");
    return body.similarSongs2.song.map((song: { id: string }) =>
        song.id.replace(/^tr-/, ""),
    );
}

async function recommendedAlbums(seedAlbumId: string): Promise<string[]> {
    const response = await request(app)
        .get("/recommendations/albums")
        .query({ seedAlbumId })
        .expect(200);
    return sortedIds(response.body.recommendations);
}

describeWithPostgres("features that read the genres of a song", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        const url = process.env.DATABASE_URL;
        if (!integrationUrl || !databaseName || !url)
            throw new Error("Missing PostgreSQL integration environment");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        await applyScaleMigrations(url);
        await prisma.user.create({
            data: { id: "listener", username: "listener" },
        });
        for (const [id, seed] of Object.entries(ARTISTS)) {
            await seedArtist(id, seed);
        }
    });

    afterAll(async () => {
        jest.restoreAllMocks();
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it("AC-2: similar songs share a genre before the rest of the artist", async () => {
        expect(await similarSongs("tagged-1")).toEqual([
            "dreamer-1",
            "tagged-2",
        ]);
        expect((await similarSongs("source-1")).sort()).toEqual([
            "edited-1",
            "edited-2",
            "source-2",
            "stored-1",
            "stored-2",
        ]);
        expect(await similarSongs("bare-1")).toEqual(["bare-2"]);
    });

    it.each([
        ["shoe_GAZE", SHOE_GAZE_SONGS],
        ["dreamy pop", ["dreamer-1", "tagged-1"]],
        ["gaze", []],
        ["%", []],
        ["_no_mood_tags", []],
    ])("AC-3: search keeps the songs of the genre %s", async (genre, found) => {
        for (const type of ["tracks", "all"]) {
            const response = await request(app)
                .get("/search")
                .query({ q: "needle", type, genre, limit: 100 })
                .expect(200);

            expect(sortedIds(response.body.tracks)).toEqual(found);
        }
    });

    it("AC-4: the genre list of search counts visible songs", async () => {
        const response = await request(app).get("/search/genres").expect(200);

        const counts: { id: string; name: string; trackCount: number }[] =
            response.body;
        expect(
            Object.fromEntries(
                counts.map(({ name, trackCount }) => [
                    name.toLowerCase(),
                    trackCount,
                ]),
            ),
        ).toEqual({
            "dreamy pop": 2,
            "filler beat": 20,
            house: 2,
            shoe_gaze: 7,
            "shoe_gaze revival": 1,
            shoexgaze: 1,
        });
        expect(counts[0]).toEqual({
            id: "dreamy pop",
            name: "dreamy pop",
            trackCount: 2,
        });
    });

    it("AC-5: album recommendations share a genre with the album", async () => {
        expect(await recommendedAlbums("source")).toEqual([
            "discover",
            "edited",
            "stored",
        ]);
        expect(await recommendedAlbums("tagged")).toEqual(["dreamer"]);
        expect(await recommendedAlbums("bare")).toEqual([]);
    });

    it("AC-7: workout radio in a transaction reads only through its client", async () => {
        const outside = jest.spyOn(prisma.artist, "findMany");
        const selection = await prisma.$transaction((client) =>
            selectLibraryRadioStationTracks(
                { type: "workout", limit: 10, userId: "listener" },
                client,
            ),
        );

        expect(sortedIds(selection.tracks)).toEqual(["stored-1", "stored-2"]);
        expect(outside).not.toHaveBeenCalled();
        outside.mockRestore();
    });

    it("AC-8: the genre mix takes a genre with enough songs, for the day", async () => {
        const names = new Set<string>();
        for (let day = 10; day < 22; day += 1) {
            const today = `2026-12-${day}`;
            const mix = await mixes.generateGenreMix("listener", today);
            expect(mix).not.toBeNull();
            expect(await mixes.generateGenreMix("listener", today)).toEqual(
                mix,
            );
            // The id is part of an address.
            expect(mix!.id).toMatch(/^genre-[0-9a-f]{16}-2026-12-\d\d$/);
            names.add(mix!.name.toLowerCase());
        }
        expect([...names].sort()).toEqual([
            "your filler beat mix",
            "your shoe_gaze mix",
        ]);
    });

    it("AC-9: a song misses genres only when no source has one", async () => {
        await prisma.track.update({
            where: { id: "bare-2" },
            data: { lastfmTags: [NOT_FOUND_TAG] },
        });
        const page = await listMetadataGap("missing-genres", {
            limit: 50,
            offset: 0,
        });

        expect(sortedIds(page.items)).toEqual([
            "bare-1",
            "bare-2",
            "blank-1",
            "tagged-2",
        ]);
        expect(page.total).toBe(4);
        await expect(getMetadataGapSummary()).resolves.toMatchObject({
            missingGenres: 4,
        });
        // The analyzer and the peer sync, which are not part of this suite,
        // write this column.
        await prisma.track.update({
            where: { id: "bare-2" },
            data: { essentiaGenres: ["Folk"] },
        });
        await expect(getMetadataGapSummary()).resolves.toMatchObject({
            missingGenres: 3,
        });
    });
});
