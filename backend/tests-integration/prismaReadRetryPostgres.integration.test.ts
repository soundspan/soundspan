import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { discoverWeeklyPrisma } from "../src/services/discoverWeekly/state";
import { spotifyImportPrisma } from "../src/services/spotifyImport/state";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

jest.mock("../src/utils/redis", () => ({ redisClient: {} }));

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const withPostgres = integrationUrl && name ? describe : describe.skip;
const track = { artist: "One", album: "Album", title: "One", duration: 180 };

withPostgres("import and Discover read retries in PostgreSQL", () => {
    let admin: Client;
    beforeAll(async () => {
        admin = await createScaleDatabase(integrationUrl!, name!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("executes a read after the preceding write in one batch", async () => {
        const where = { id: "batch" };
        const lookup = spotifyImportPrisma.trackTidal.findUnique({ where });
        const create = spotifyImportPrisma.trackTidal.create({
            data: { ...track, ...where, tidalId: 1 },
        });
        const [created, found] = await spotifyImportPrisma.$transaction([
            create,
            lookup,
        ]);
        expect(created.id).toBe(where.id);
        expect(found?.id).toBe(where.id);
    });

    it("keeps delegate calls lazy outside transactions", async () => {
        const where = { id: "lazy" };
        const lookup = discoverWeeklyPrisma.trackTidal.findUnique({ where });
        await prisma.trackTidal.create({
            data: { ...track, ...where, tidalId: 2 },
        });
        const [first, again] = await Promise.all([lookup, lookup]);
        expect(first?.id).toBe(where.id);
        expect(again).toEqual(first);
    });

    it("rolls back a failed callback once without replaying its side effects", async () => {
        const problem = new Error("Connection reset");
        const where = { id: "rollback" };
        let calls = 0;
        const pending = discoverWeeklyPrisma.$transaction(async (tx) => {
            calls++;
            await tx.trackTidal.create({
                data: { ...track, ...where, tidalId: 3 },
            });
            const found = await tx.trackTidal.findUnique({ where });
            expect(found?.id).toBe(where.id);
            throw problem;
        });
        await expect(pending).rejects.toBe(problem);
        expect(await prisma.trackTidal.findUnique({ where })).toBeNull();
        expect(calls).toBe(1);
    });
});
