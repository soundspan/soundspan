import type { Client } from "pg";
import { updateMultipleArtistCounts } from "../src/services/artistCountsService";
import { prisma } from "../src/utils/db";
import { readLibraryArtist } from "../src/services/libraryArtistReads";
import { searchLibraryMusic } from "../src/services/librarySearchReads";
import {
    LIBRARY_ALBUM_WHERE,
    LIBRARY_TRACK_WHERE,
} from "../src/routes/subsonic/shared";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationDatabaseUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationDatabaseUrl && databaseName ? describe : describe.skip;
const ARTIST_IDS = [
    "subsonic-visible",
    "subsonic-removed",
    "subsonic-empty",
    "subsonic-discover",
];
const ALBUM_IDS = [
    "subsonic-visible-album",
    "subsonic-removed-album",
    "subsonic-discover-album",
];
const ROCK_TRACK_IDS = Array.from(
    { length: 9 },
    (_, index) => `subsonic-rock-${index + 1}`,
);

async function seedArtist(id: string): Promise<void> {
    await prisma.artist.create({
        data: { id, mbid: `${id}-mbid`, name: id },
    });
}

async function seedAlbum(id: string, artistId: string): Promise<void> {
    await prisma.album.create({
        data: {
            id,
            rgMbid: `${id}-mbid`,
            artistId,
            title: id,
            primaryType: "Album",
        },
    });
}

async function seedDiscoverAlbum(): Promise<void> {
    await prisma.album.create({
        data: {
            id: ALBUM_IDS[2],
            rgMbid: `${ALBUM_IDS[2]}-mbid`,
            artistId: ARTIST_IDS[3],
            title: ALBUM_IDS[2],
            primaryType: "Album",
            location: "DISCOVER",
        },
    });
}

async function seedTrack(
    id: string,
    albumId: string,
    trackNo: number,
    removedAt: Date | null = null,
): Promise<void> {
    await prisma.track.create({
        data: {
            id,
            albumId,
            title: id,
            trackNo,
            duration: 180,
            fileModified: new Date("2026-08-25T00:00:00.000Z"),
            fileSize: 1_000,
            removedAt,
        },
    });
}

async function seedFixtureTracks(): Promise<void> {
    await Promise.all(
        ROCK_TRACK_IDS.map((trackId, index) =>
            seedTrack(trackId, ALBUM_IDS[0], index + 1),
        ),
    );
    await Promise.all([
        seedTrack("catalog-track:duplicate", ALBUM_IDS[0], 1),
        seedTrack(
            "subsonic-removed-track",
            ALBUM_IDS[1],
            1,
            new Date("2026-08-25T01:00:00.000Z"),
        ),
        seedTrack("subsonic-jazz-track", ALBUM_IDS[0], 10),
        seedTrack("subsonic-discover-rock", ALBUM_IDS[2], 1),
    ]);
}

async function seedFixture(): Promise<void> {
    await Promise.all(ARTIST_IDS.map(seedArtist));
    await Promise.all([
        seedAlbum(ALBUM_IDS[0], ARTIST_IDS[0]),
        seedAlbum(ALBUM_IDS[1], ARTIST_IDS[1]),
        seedDiscoverAlbum(),
    ]);
    await seedFixtureTracks();
}

describeWithPostgres("Subsonic browse PostgreSQL behavior", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        if (!integrationDatabaseUrl || !databaseName) {
            throw new Error("PostgreSQL integration environment is missing");
        }
        admin = await createScaleDatabase(integrationDatabaseUrl, databaseName);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedFixture();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    it("keeps denormalized artist membership equal to the computed predicate", async () => {
        await updateMultipleArtistCounts(ARTIST_IDS);
        const [countsDerived, predicateDerived] = await Promise.all([
            prisma.artist.findMany({
                where: { libraryAlbumCount: { gt: 0 } },
                select: { id: true },
                orderBy: { id: "asc" },
            }),
            prisma.artist.findMany({
                where: { albums: { some: LIBRARY_ALBUM_WHERE } },
                select: { id: true },
                orderBy: { id: "asc" },
            }),
        ]);

        expect(countsDerived).toEqual(predicateDerived);
        expect(countsDerived).toEqual([{ id: ARTIST_IDS[0] }]);
    });

    it("omits catalogue duplicates from artist totals and search results", async () => {
        const expected = ["subsonic-jazz-track", ...ROCK_TRACK_IDS];
        const scope = {
            albumLocations: ["LIBRARY", "FEDERATED"] as const,
            trackWhere: LIBRARY_TRACK_WHERE,
        };
        const artist = await readLibraryArtist({
            ...scope,
            lookup: { id: ARTIST_IDS[0] },
            requireVisibleAlbum: true,
            albumOrder: "year-title",
        });
        expect(artist?.albums[0].tracks).toHaveLength(expected.length);

        const page = { limit: 20, offset: 0 };
        const results = await searchLibraryMusic({
            ...scope,
            query: ARTIST_IDS[0],
            artists: page,
            albums: page,
            tracks: page,
        });
        expect(results.tracks.map((track) => track.id).sort()).toEqual(
            expected,
        );
        expect(results.albums[0].songCount).toBe(expected.length);
    });

});
