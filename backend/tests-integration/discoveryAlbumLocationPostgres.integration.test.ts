import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { Client } from "pg";
import { MusicScannerService } from "../src/services/musicScanner";
import { prisma } from "../src/utils/db";
import { runDataIntegrityCheck } from "../src/workers/dataIntegrity";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

// Run the real scanner, data check and database. Tags come from the file path.
jest.mock(
    "p-queue",
    () =>
        class {
            add<T>(task: () => Promise<T>) {
                return task();
            }
            async onSizeLessThan() {}
            async onIdle() {}
        },
);
jest.mock("../src/services/searchCacheVersion", () => ({
    bumpSearchCacheVersion: async () => undefined,
}));
jest.mock("../src/services/metadata/albumCoverResolver", () => ({
    resolveAlbumCover: jest.fn(),
}));
jest.mock("../src/services/trackMappingService", () => ({
    trackMappingService: { createMapping: jest.fn() },
}));
jest.mock("../src/services/audioHash", () => ({
    computeAudioStreamHash: async (path: string) => `sha256:${path}`,
}));
jest.mock("music-metadata", () => ({
    parseFile: async (path: string) => mockReadTags(path),
}));

const url = process.env.INTEGRATION_DATABASE_URL;
const database = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && database ? describe : describe.skip;
const WEEK = new Date("2026-12-21T00:00:00Z");

let root: string;
/** Tags that differ from the folder names. */
let tags: { artist?: string; album?: string; mbReleaseGroupId?: string };

function mockReadTags(path: string) {
    const [artist, album, title] = relative(root, path).split("/").slice(-3);
    return {
        common: {
            title,
            trackNumber: 1,
            album,
            artist,
            ...tags,
        },
        format: { duration: 180, codec: "FLAC" },
    };
}

async function addFile(path: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
}

async function scan() {
    await new MusicScannerService().scanLibrary(root);
}

async function songAt(path: string) {
    return prisma.track.findUnique({
        where: { filePath: path },
        select: {
            id: true,
            album: { select: { id: true, location: true, ownedBy: true } },
            likedBy: { select: { userId: true } },
        },
    });
}

/** Discover Weekly saves a recommendation and a download in the same table. */
async function addDiscovery(
    artistName: string,
    albumTitle: string,
    lidarrAlbumId: number | null = null,
) {
    await prisma.discoveryAlbum.create({
        data: {
            userId: "listener",
            rgMbid: `rg-${artistName}-${albumTitle}`,
            artistName,
            albumTitle,
            lidarrAlbumId,
            weekStartDate: WEEK,
            downloadedAt: WEEK,
        },
    });
}

/** A library song in the state that older versions left behind. */
async function addWronglyMarkedSong(path: string) {
    await addFile(path);
    await scan();
    const { id, album } = (await songAt(path))!;
    await prisma.ownedAlbum.deleteMany();
    await prisma.album.update({
        where: { id: album.id },
        data: { location: "DISCOVER" },
    });
    return { id, albumId: album.id };
}

async function waitForBlockedUpdate(database: Client): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        const { rowCount } = await database.query(
            `SELECT 1 FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (rowCount) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("The data check did not wait for the album");
}

suite("discovery album location", () => {
    let admin: Client;
    let other: Client;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, database!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        other = new Client({ connectionString: process.env.DATABASE_URL });
        await other.connect();
        await prisma.user.create({
            data: { id: "listener", username: "listener", passwordHash: "x" },
        });
    });

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "discovery-location-"));
        tags = {};
        await prisma.discoveryAlbum.deleteMany();
        await prisma.downloadJob.deleteMany();
        await prisma.discoveryBatch.deleteMany();
        await prisma.ownedAlbum.deleteMany();
        await prisma.artist.deleteMany();
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    afterAll(async () => {
        await prisma.$disconnect();
        await other?.end();
        if (admin) await dropScaleDatabase(admin, database!);
    });

    it("keeps a song whose album title matches a recommendation by another artist", async () => {
        const path = "Red Hot Chili Peppers/Greatest Hits/01 Song.flac";
        await addDiscovery("Foo Fighters", "Greatest Hits");
        await addFile(path);

        await scan();
        const scanned = await songAt(path);
        await prisma.likedTrack.create({
            data: { userId: "listener", trackId: scanned!.id },
        });
        await runDataIntegrityCheck();

        const kept = await songAt(path);
        expect(scanned?.album.location).toBe("LIBRARY");
        expect(kept).toMatchObject({
            id: scanned!.id,
            album: { location: "LIBRARY" },
            likedBy: [{ userId: "listener" }],
        });
    });

    it("keeps an untagged song when a recommendation has no album title either", async () => {
        const path = "Wet Leg/Wet Leg/05 Song.flac";
        tags = { album: "Unknown Album" };
        await addDiscovery("Lana Del Rey", "Unknown Album");
        await addFile(path);

        await scan();
        await runDataIntegrityCheck();

        expect((await songAt(path))?.album.location).toBe("LIBRARY");
    });

    it("puts new music by a recommended artist into the library", async () => {
        const recommended = "Artist/Recommended/01 Song.flac";
        const other = "Artist/Other Album/01 Song.flac";
        await addDiscovery("Artist", "Recommended");
        await addFile(recommended);
        await addFile(other);

        await scan();

        expect((await songAt(recommended))?.album.location).toBe("LIBRARY");
        expect((await songAt(other))?.album.location).toBe("LIBRARY");
    });

    it("returns an album that an older version marked as discovery", async () => {
        const path = "Masta Killa/Balance/01 Song.flac";
        const { id } = await addWronglyMarkedSong(path);
        await addDiscovery("Van Halen", "Balance");

        await expect(runDataIntegrityCheck()).resolves.toMatchObject({
            releasedAlbums: 1,
            mislocatedAlbums: 0,
        });

        expect(await songAt(path)).toMatchObject({
            id,
            album: {
                location: "LIBRARY",
                ownedBy: [{ source: "native_scan" }],
            },
        });
        await expect(
            prisma.artist.findFirst({
                select: { libraryAlbumCount: true, discoveryAlbumCount: true },
            }),
        ).resolves.toEqual({ libraryAlbumCount: 1, discoveryAlbumCount: 0 });
        await expect(runDataIntegrityCheck()).resolves.toMatchObject({
            releasedAlbums: 0,
            mislocatedAlbums: 0,
        });
    });

    it("leaves an album alone that another connection moves first", async () => {
        const path = "Masta Killa/Balance/01 Song.flac";
        const { albumId } = await addWronglyMarkedSong(path);
        await other.query("BEGIN");
        await other.query(
            `UPDATE "Album" SET location = 'LIBRARY' WHERE id = $1`,
            [albumId],
        );

        const check = runDataIntegrityCheck();
        try {
            await waitForBlockedUpdate(other);
        } finally {
            await other.query("COMMIT");
        }

        await expect(check).resolves.toMatchObject({ releasedAlbums: 0 });
        await expect(prisma.ownedAlbum.count()).resolves.toBe(0);
    });

    it("moves an album and its ownership together or not at all", async () => {
        const path = "Masta Killa/Balance/01 Song.flac";
        await addWronglyMarkedSong(path);
        await other.query(
            `ALTER TABLE "OwnedAlbum"
             ADD CONSTRAINT reject_ownership CHECK (source <> 'native_scan')`,
        );

        try {
            await expect(runDataIntegrityCheck()).rejects.toThrow(
                "reject_ownership",
            );
        } finally {
            await other.query(
                `ALTER TABLE "OwnedAlbum" DROP CONSTRAINT reject_ownership`,
            );
        }

        expect((await songAt(path))?.album).toMatchObject({
            location: "DISCOVER",
            ownedBy: [],
        });
    });

    it("keeps a downloaded album in discovery", async () => {
        const path = "Broods/Evergreen/01 Song.flac";
        await addDiscovery("Broods", "Evergreen", 7);
        await addFile(path);

        await scan();
        await runDataIntegrityCheck();

        expect((await songAt(path))?.album.location).toBe("DISCOVER");
    });

    it.each([
        [
            "release group",
            "Guest/Other Title/01 Song.flac",
            { mbReleaseGroupId: "rg-Broods-Evergreen" },
        ],
        [
            "title and artist folder",
            "Broods/Evergreen/01 Song.flac",
            { artist: "Guest" },
        ],
        [
            "artist while the library has no other album",
            "Broods/Conscious/01 Song.flac",
            {},
        ],
    ])("finds a download by its %s", async (_proof, path, fileTags) => {
        tags = fileTags;
        await addDiscovery("Broods", "Evergreen", 7);
        await addFile(path);

        await scan();

        expect((await songAt(path))?.album.location).toBe("DISCOVER");
    });

    it("puts new music into the library when the library has the downloaded artist", async () => {
        const owned = "Broods/Conscious/01 Song.flac";
        const added = "Broods/Space Island/01 Song.flac";
        await addFile(owned);
        await scan();
        await addDiscovery("Broods", "Evergreen", 7);
        await addFile(added);

        await scan();

        expect((await songAt(added))?.album.location).toBe("LIBRARY");
    });

    it("keeps a download in discovery until its playlist exists", async () => {
        const path = "Broods/Evergreen/01 Song.flac";
        const batch = await prisma.discoveryBatch.create({
            data: { userId: "listener", weekStart: WEEK, targetSongCount: 1 },
        });
        await prisma.downloadJob.create({
            data: {
                userId: "listener",
                subject: "Broods - Evergreen",
                type: "album",
                targetMbid: "rg-evergreen",
                status: "completed",
                metadata: { artistName: "Broods", albumTitle: "Evergreen" },
                discoveryBatchId: batch.id,
            },
        });
        await addFile(path);

        await scan();
        await runDataIntegrityCheck();

        expect((await songAt(path))?.album.location).toBe("DISCOVER");
    });

    it("leaves the songs in the discovery folder alone", async () => {
        const path = "discovery/Artist/Album/01 Song.flac";
        await addFile(path);

        await scan();
        await runDataIntegrityCheck();

        expect((await songAt(path))?.album.location).toBe("DISCOVER");
    });
});
