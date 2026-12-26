import type { AlbumLocation } from "@prisma/client";
import type { Client } from "pg";
import {
    hasLibraryMusic,
    isDownloadingElsewhere,
} from "../src/services/discoverWeekly/artistInUse";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;

async function seedArtist(
    id: string,
    mbid: string,
    location: AlbumLocation | null,
): Promise<void> {
    await prisma.artist.create({
        data: {
            id,
            name: id,
            normalizedName: id,
            mbid,
            ...(location && {
                albums: {
                    create: {
                        title: "Album",
                        rgMbid: `rg-${id}`,
                        primaryType: "Album",
                        location,
                    },
                },
            }),
        },
    });
}

describeWithPostgres("library music of a discovery artist", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
        await seedArtist("owned", "mbid-owned", "LIBRARY");
        await seedArtist("bjork", "temp-bjork", "LIBRARY");
        await seedArtist("found", "mbid-found", "DISCOVER");
        await seedArtist("listed", "mbid-listed", "CATALOG");
        await seedArtist("empty", "mbid-empty", null);
    });
    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it.each([
        [{ mbid: "mbid-owned" }, true],
        [{ mbid: "mbid-bjork", name: "Björk" }, true],
        [{ mbid: "mbid-bjork" }, false],
        [{ mbid: "mbid-found", name: "found" }, false],
        [{ mbid: "mbid-listed", name: "listed" }, false],
        [{ mbid: "mbid-empty", name: "empty" }, false],
        [{ mbid: "mbid-unknown", name: "unknown" }, false],
    ])("answers for %j: %s", async (artist, expected) => {
        await expect(hasLibraryMusic(artist)).resolves.toBe(expected);
    });

    it("finds downloads of an artist outside the batch only", async () => {
        const user = await prisma.user.create({
            data: { username: "alice", passwordHash: "x" },
        });
        const batches = await Promise.all(
            ["mine", "other"].map((id) =>
                prisma.discoveryBatch.create({
                    data: {
                        id,
                        userId: user.id,
                        weekStart: new Date("2026-02-16T00:00:00.000Z"),
                        targetSongCount: 1,
                        status: "downloading",
                    },
                }),
            ),
        );
        const addJob = (
            artistMbid: string,
            status: string,
            discoveryBatchId: string | null,
        ) =>
            prisma.downloadJob.create({
                data: {
                    userId: user.id,
                    subject: artistMbid,
                    type: "album",
                    targetMbid: `rg-${artistMbid}`,
                    status,
                    discoveryBatchId,
                    metadata: { artistMbid },
                },
            });
        await addJob("in-mine", "processing", batches[0].id);
        await addJob("in-other", "processing", batches[1].id);
        await addJob("by-hand", "pending", null);
        await addJob("finished", "completed", batches[1].id);

        const answers = await Promise.all(
            ["in-mine", "in-other", "by-hand", "finished"].map((mbid) =>
                isDownloadingElsewhere("mine", mbid),
            ),
        );
        expect(answers).toEqual([false, true, true, false]);
    });
});
