import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Prisma } from "@prisma/client";
import { Client } from "pg";
import { prisma } from "../src/utils/db";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres = url && databaseName ? describe : describe.skip;
const migrationPath = resolve(
    __dirname,
    "../prisma/migrations/20261226090000_reenrich_artists_without_music_data/migration.sql",
);
const SIMILAR = [{ name: "Moby", mbid: null, match: 1 }];

async function runMigration(): Promise<void> {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
        await client.query(readFileSync(migrationPath, "utf8"));
    } finally {
        await client.end();
    }
}

async function seedArtist(
    id: string,
    data: Partial<Prisma.ArtistCreateInput>,
): Promise<void> {
    await prisma.artist.create({
        data: {
            id,
            name: id,
            normalizedName: id,
            mbid: `mbid-${id}`,
            enrichmentStatus: "completed",
            similarArtistsJson: SIMILAR,
            genres: ["rock"],
            albums: {
                create: {
                    title: "Album",
                    rgMbid: `rg-${id}`,
                    primaryType: "Album",
                },
            },
            ...data,
        },
    });
}

describeWithPostgres("artists without music data", () => {
    let admin: Client | undefined;

    beforeAll(async () => {
        admin = await createScaleDatabase(url!, databaseName!);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin) await dropScaleDatabase(admin, databaseName!);
    });

    it("are looked up again, and nothing stored is lost", async () => {
        await seedArtist("complete", {});
        await seedArtist("failed", {
            enrichmentStatus: "failed",
            similarArtistsJson: Prisma.DbNull,
        });
        await seedArtist("no-similar", { similarArtistsJson: Prisma.DbNull });
        await seedArtist("empty-similar", { similarArtistsJson: [] });
        await seedArtist("no-genres", { genres: Prisma.DbNull });
        await seedArtist("empty-genres", { genres: [] });

        // The worker skips an artist without music, so it must stay completed.
        await seedArtist("without-music", {
            genres: Prisma.DbNull,
            albums: undefined,
        });
        await seedArtist("streamed", {
            genres: Prisma.DbNull,
            albums: undefined,
            tracksTidal: {
                create: {
                    tidalId: 1,
                    title: "Song",
                    artist: "streamed",
                    album: "Album",
                    duration: 1,
                },
            },
        });

        await runMigration();

        const rows = await prisma.artist.findMany({ orderBy: { id: "asc" } });
        expect(
            rows.map(({ id, enrichmentStatus }) => [id, enrichmentStatus]),
        ).toEqual([
            ["complete", "completed"],
            ["empty-genres", "pending"],
            ["empty-similar", "pending"],
            ["failed", "failed"],
            ["no-genres", "pending"],
            ["no-similar", "pending"],
            ["streamed", "pending"],
            ["without-music", "completed"],
        ]);
        expect(rows.find(({ id }) => id === "no-genres")).toMatchObject({
            similarArtistsJson: SIMILAR,
        });
    });
});
