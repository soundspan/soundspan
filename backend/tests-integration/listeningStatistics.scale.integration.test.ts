import { Client } from "pg";
import { getListeningStatistics } from "../src/services/listeningStatistics";
import type { StatisticsRequest } from "../src/services/listeningStatistics/statisticsPeriod";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;

const TRACK_COUNT = 100_000;
const PLAYED_TRACK_COUNT = 40_000;
const PLAY_COUNT = 500_000;
const YEARS = 5;
const BUDGET_MS = 10_000;
const now = new Date("2026-06-15T12:00:00.000Z");

async function seedLibrary(database: Client): Promise<void> {
    await database.query(`
        INSERT INTO "User" (id, username) VALUES ('listener', 'listener'), ('other', 'other');
        INSERT INTO "Artist" (id, mbid, name)
        SELECT 'artist-' || n, 'artist-' || n, 'Artist ' || n FROM generate_series(0, 999) AS n;
        INSERT INTO "Album" (id, "rgMbid", "artistId", title, "primaryType")
        SELECT 'album-' || n, 'album-' || n, 'artist-' || (n % 1000), 'Album ' || n, 'Album'
        FROM generate_series(0, 7999) AS n;
    `);
    // Every tenth recording also exists as a second copy with the same MBID.
    await database.query(
        `INSERT INTO "Track" (id, "albumId", title, "trackNo", duration, "fileModified", "fileSize", "updatedAt", "audioHash", "recordingMbid")
         SELECT 'track-' || n, 'album-' || (n % 8000), 'Track ' || n, 1, 240, now(), 1000, now(), 'sha256:' || n,
                CASE WHEN n % 10 < 2 THEN 'mbid-' || (n / 10) END
         FROM generate_series(0, $1::int - 1) AS n`,
        [TRACK_COUNT],
    );
}

async function seedPlays(database: Client): Promise<void> {
    await database.query(
        `INSERT INTO "Play" (id, "userId", "trackId", "playedAt", "recordedTrackKey")
         SELECT 'play-' || listener || n, listener, 'track-' || (n % $2::int),
                $3::timestamp - (n::float8 / $1::int) * make_interval(years => $4::int),
                'library:track-' || (n % $2::int)
         FROM generate_series(0, $1::int - 1) AS n, unnest(ARRAY['listener', 'other']) AS listener`,
        [PLAY_COUNT, PLAYED_TRACK_COUNT, "2026-06-15 11:00:00", YEARS],
    );
    await database.query(
        'ANALYZE "Artist"; ANALYZE "Album"; ANALYZE "Track"; ANALYZE "Play";',
    );
}

describeWithPostgres("listening statistics over a large history", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        const database = new Client({
            connectionString: process.env.DATABASE_URL,
        });
        await database.connect();
        try {
            await seedLibrary(database);
            await seedPlays(database);
        } finally {
            await database.end();
        }
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it.each<StatisticsRequest>([
        { period: "30d", timezone: "America/New_York" },
        { period: "year", year: 2025, timezone: "America/New_York" },
        { period: "all", timezone: "America/New_York" },
    ])("computes $period within its budget", async (request) => {
        const startedAt = performance.now();
        const result = await getListeningStatistics("listener", request, now);
        const elapsedMs = performance.now() - startedAt;

        expect(elapsedMs).toBeLessThan(BUDGET_MS);
        expect(result.totals.plays).toBeGreaterThan(0);
        expect(result.coverage).toEqual({
            played: PLAYED_TRACK_COUNT,
            total: TRACK_COUNT,
        });
        expect(JSON.stringify(result).length).toBeLessThan(64 * 1024);
        if (request.period === "all") {
            expect(result.totals.plays).toBe(PLAY_COUNT);
            // One in ten recordings groups two copies.
            expect(result.totals.recordings).toBe(PLAYED_TRACK_COUNT * 0.9);
        }
    });
});
