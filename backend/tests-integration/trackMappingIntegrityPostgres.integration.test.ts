import type { Client } from "pg";
import { prisma } from "../src/utils/db";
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

    it("preserves partial links and the retention clock on provider deletion", async () => {
        await prisma.trackTidal.create({
            data: { ...track, tidalId: 101, id: "tidal" },
        });
        await prisma.trackYtMusic.create({
            data: { ...track, id: "yt", videoId: "test1234567" },
        });
        const links = {
            ...common,
            trackTidalId: "tidal",
            trackYtMusicId: "yt",
        };
        await prisma.trackMapping.createMany({
            data: [
                { ...links, id: "active" },
                { ...links, id: "retired", stale: true, staleAt: when },
            ],
        });
        await prisma.trackTidal.delete({ where: { id: "tidal" } });
        expect(
            await prisma.trackMapping.findMany({
                orderBy: { id: "asc" },
                select: {
                    id: true,
                    trackTidalId: true,
                    trackYtMusicId: true,
                    stale: true,
                    staleAt: true,
                },
            }),
        ).toEqual([
            {
                id: "active",
                trackTidalId: null,
                trackYtMusicId: "yt",
                stale: false,
                staleAt: null,
            },
            {
                id: "retired",
                trackTidalId: null,
                trackYtMusicId: "yt",
                stale: true,
                staleAt: when,
            },
        ]);
    });

    it("rejects a missing provider reference under the deployed foreign key", async () => {
        await expect(
            prisma.trackMapping.create({
                data: { ...common, trackTidalId: "missing" },
            }),
        ).rejects.toMatchObject({ code: "P2003" });
    });
});
