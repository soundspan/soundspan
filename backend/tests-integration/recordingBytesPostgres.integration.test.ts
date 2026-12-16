import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { RestoreMigrationError } from "../src/services/backup/backupErrors";
import { readImageMigrations } from "../src/services/backup/restoreCompatibility";
import {
    deployCurrentMigrations,
    replayBackupMigrations,
} from "../src/services/backup/restoreMigrationReplay";
import { prisma } from "../src/utils/db";
import { createScaleDatabase, dropScaleDatabase } from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const migration = "20261216143000_widen_recording_byte_counts";
const modified = new Date("2026-02-03T04:05:06.000Z");
const priorLimit = 2_147_483_647;

async function seedLibrary() {
    await prisma.artist.create({
        data: { id: "artist", name: "Artist", mbid: "artist" },
    });
    await prisma.album.create({
        data: {
            id: "album",
            artistId: "artist",
            title: "Album",
            primaryType: "Album",
            rgMbid: "release",
        },
    });
    await addRecording("original", priorLimit);
}

async function addRecording(id: string, bytes: number) {
    await prisma.track.create({
        data: {
            id,
            albumId: "album",
            title: id,
            trackNo: 1,
            duration: 90,
            fileSize: bytes,
            filePath: id + ".flac",
            fileModified: modified,
            transcodedFiles: {
                create: {
                    id,
                    quality: "medium",
                    cachePath: id + ".mp3",
                    sourceModified: modified,
                    cacheSize: bytes,
                },
            },
        },
        select: { id: true },
    });
}

async function expectRecording(id: string, bytes: number) {
    const row = await prisma.track.findUniqueOrThrow({
        where: { filePath: id + ".flac" },
        select: {
            id: true,
            fileSize: true,
            fileModified: true,
            transcodedFiles: { select: { id: true, cacheSize: true } },
        },
    });
    expect(row).toEqual({
        id,
        fileModified: modified,
        fileSize: BigInt(bytes),
        transcodedFiles: [{ id, cacheSize: BigInt(bytes) }],
    });
}

async function tableTypes(db: Client) {
    const result = await db.query<{ udt_name: string }>(
        `SELECT udt_name FROM information_schema.columns
          WHERE table_schema = 'public'
            AND (table_name, column_name) IN
                (('Track','fileSize'), ('TranscodedFile','cacheSize'), ('PodcastEpisode','fileSize'))
          ORDER BY table_name`,
    );
    return result.rows.map((row) => row.udt_name);
}

async function indexes(db: Client) {
    const result = await db.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE schemaname='public'
          AND tablename IN ('Track','TranscodedFile') ORDER BY indexname`,
    );
    return result.rows.map((row) => row.indexdef);
}

async function deployPrior(directory: string, databaseUrl: string) {
    const all = await readImageMigrations(
        join(__dirname, "../prisma/migrations"),
    );
    const prior = all.filter((entry) => entry.name < migration);
    await replayBackupMigrations(directory, prior, databaseUrl);
}

async function expectBlockedMigration(db: Client, databaseUrl: string) {
    await prisma.$transaction(
        async (tx) => {
            // Hold a read lock on the second relation until deploy exits.
            await tx.transcodedFile.findFirstOrThrow({ select: { id: true } });
            await expect(
                deployCurrentMigrations(
                    databaseUrl,
                    AbortSignal.timeout(25_000),
                ),
            ).rejects.toBeInstanceOf(RestoreMigrationError);
        },
        { timeout: 30_000 },
    );
    // Check the failed migration record. CLI diagnostics vary across Prisma versions.
    const failed = await db.query(
        `SELECT 1 FROM "_prisma_migrations" WHERE migration_name=$1
           AND finished_at IS NULL AND rolled_back_at IS NULL`,
        [migration],
    );
    expect(failed.rowCount).toBe(1);
}

suite("recording byte migration", () => {
    let admin: Client | undefined;
    let db: Client;
    let databaseUrl: string;
    let directory: string | undefined;

    afterAll(async () => {
        await prisma.$disconnect();
        await db?.end();
        if (admin && name) await dropScaleDatabase(admin, name);
        if (directory) await rm(directory, { recursive: true, force: true });
    });

    beforeAll(async () => {
        if (!url || !name || !process.env.DATABASE_URL)
            throw new Error("Missing throwaway database");
        databaseUrl = process.env.DATABASE_URL;
        db = new Client({ connectionString: databaseUrl });
        admin = await createScaleDatabase(url, name);
        directory = await mkdtemp(join(tmpdir(), "recording-size-"));
        await db.connect();
        await deployPrior(directory, databaseUrl);
        expect(await tableTypes(db)).toEqual(["int4", "int4", "int4"]);
        await seedLibrary();
    });

    it("rolls back on a lock timeout and widens both counters on retry without losing data or indexes", async () => {
        const before = await indexes(db);
        expect(before.length).toBeGreaterThan(2);
        await expectBlockedMigration(db, databaseUrl);
        expect(await tableTypes(db)).toEqual(["int4", "int4", "int4"]);
        expect(await indexes(db)).toEqual(before);
        await expectRecording("original", priorLimit);

        const root = join(__dirname, "..");
        await promisify(execFile)(
            join(root, "node_modules/.bin/prisma"),
            ["migrate", "resolve", "--rolled-back", migration],
            {
                cwd: root,
                env: { ...process.env, DATABASE_URL: databaseUrl },
                timeout: 30_000,
            },
        );
        await deployCurrentMigrations(databaseUrl);
        expect(await tableTypes(db)).toEqual(["int4", "int8", "int8"]);
        expect(await indexes(db)).toEqual(before);
        await expectRecording("original", priorLimit);
        await addRecording("boundary", priorLimit + 1);
        await addRecording("large", 4_294_967_297);
        await expectRecording("boundary", priorLimit + 1);
        await expectRecording("large", 4_294_967_297);
    });
});
