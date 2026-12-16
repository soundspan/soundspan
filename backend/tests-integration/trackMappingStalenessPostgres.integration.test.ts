import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { retireOrphanedMappings } from "../src/services/trackMappingHealth";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const withPostgres = integrationUrl && name ? describe : describe.skip;
const when = new Date("2026-01-01T00:00:00.000Z");
const track = { artist: "One", album: "Album", title: "One", duration: 180 };
const common = { createdAt: when, confidence: 1, source: "manual" };
const empty = { marked: 0, failed: 0 };

async function seedCatalog() {
    const ids = Array.from({ length: 102 }, (_, i) => i + 1);
    await prisma.trackTidal.createMany({
        data: ids.map((n) => ({ ...track, tidalId: n, id: "tidal-" + n })),
    });
    await prisma.trackYtMusic.create({
        data: { ...track, id: "yt", videoId: "test1234567" },
    });
    await prisma.trackMapping.createMany({
        data: ids.slice(0, 100).map((n) => ({
            ...common,
            id: "first-" + n,
            trackTidalId: "tidal-" + n,
        })),
    });
    return prisma.trackMapping.create({
        data: {
            ...common,
            id: "last",
            trackTidalId: "tidal-101",
            trackYtMusicId: "yt",
        },
    });
}

async function verifyUnchanged(id: string, tidal: string | null) {
    const actual = await prisma.trackMapping.findUniqueOrThrow({
        where: { id },
    });
    expect(actual.trackTidalId).toBe(tidal);
    expect(actual.trackYtMusicId).toBe("yt");
    expect(actual.stale).toBe(false);
    expect(actual.staleAt).toBeNull();
}

withPostgres("track mapping health in PostgreSQL", () => {
    let admin: Client;
    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, name!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it("keeps partial links after SetNull, even with a delayed snapshot", async () => {
        const snapshot = await seedCatalog();
        expect(await retireOrphanedMappings(prisma, when)).toEqual(empty);
        await prisma.trackTidal.delete({ where: { id: "tidal-101" } });
        await verifyUnchanged(snapshot.id, null);
        // Supply the row as a candidate from before deletion. The checked write is real.
        jest.spyOn(prisma.trackMapping, "findMany").mockResolvedValueOnce([
            snapshot,
        ]);
        expect(await retireOrphanedMappings(prisma, when)).toEqual(empty);
        await verifyUnchanged(snapshot.id, null);
        expect(await retireOrphanedMappings(prisma, when)).toEqual(empty);
        expect(
            await retireOrphanedMappings(prisma, when, {
                createdAt: when,
                id: "first-99",
            }),
        ).toEqual(empty);
        expect(
            await prisma.trackMapping.count({
                where: { stale: false, id: { startsWith: "first-" } },
            }),
        ).toBe(100);
    });

    it("does not retire a repaired mapping when the target exists at write time", async () => {
        await prisma.trackTidal.create({
            data: { ...track, tidalId: 200, id: "restored" },
        });
        const row = await prisma.trackMapping.create({
            data: { ...common, id: "repaired", trackTidalId: "restored" },
        });
        jest.spyOn(prisma.trackMapping, "findMany").mockResolvedValueOnce([
            row,
        ]);
        expect(await retireOrphanedMappings(prisma, when)).toEqual(empty);
        expect(
            await prisma.trackMapping.findUnique({ where: { id: row.id } }),
        ).toEqual(row);
    });

    it("preserves the retention clock when another writer retires the link", async () => {
        const target = await prisma.trackYtMusic.create({
            data: { ...track, id: "other", videoId: "test9000000" },
        });
        const snapshot = await prisma.trackMapping.create({
            data: { ...common, id: "raced", trackYtMusicId: target.id },
        });
        const retired = await prisma.trackMapping.update({
            where: { id: snapshot.id },
            data: { stale: true, staleAt: when },
        });
        jest.spyOn(prisma.trackMapping, "findMany")
            .mockResolvedValueOnce([snapshot])
            .mockResolvedValueOnce([snapshot]);
        const later = new Date(when.getTime() + 1000);
        const results = await Promise.all([
            retireOrphanedMappings(prisma, later),
            retireOrphanedMappings(prisma, later),
        ]);
        expect(results).toEqual([empty, empty]);
        expect(
            await prisma.trackMapping.findUnique({
                where: { id: snapshot.id },
            }),
        ).toEqual(retired);
    });

    it("rejects a missing provider reference under the deployed foreign key", async () => {
        await expect(
            prisma.trackMapping.create({
                data: { ...common, trackTidalId: "missing" },
            }),
        ).rejects.toMatchObject({ code: "P2003" });
    });
});
