import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import {
    findPendingMigrations,
    readBundledMigrations,
} from "../src/utils/migrationReadiness";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const integrationUrl = process.env.INTEGRATION_DATABASE_URL;
const databaseName = process.env.VIBE_INTEGRATION_DATABASE;
const describeWithPostgres =
    integrationUrl && databaseName ? describe : describe.skip;

describeWithPostgres("migration readiness", () => {
    let admin: Client | undefined;
    let bundled: string[];

    beforeAll(async () => {
        if (!integrationUrl || !databaseName)
            throw new Error("PostgreSQL integration environment is missing");
        admin = await createScaleDatabase(integrationUrl, databaseName);
        bundled = await readBundledMigrations();
    });

    afterAll(async () => {
        await prisma.$disconnect();
        if (admin && databaseName) await dropScaleDatabase(admin, databaseName);
    });

    // The cases run in order on one database, as an install does.
    it("reports every migration on an empty database", async () => {
        expect(bundled.length).toBeGreaterThan(100);
        await expect(findPendingMigrations(bundled)).resolves.toEqual(bundled);
    });

    it("reports nothing after the real migration chain", async () => {
        await applyScaleMigrations(process.env.DATABASE_URL ?? "");
        await expect(findPendingMigrations(bundled)).resolves.toEqual([]);
    });

    it.each([
        ["still runs", null, null],
        ["was rolled back", new Date(), new Date()],
    ])("reports an older migration that %s", async (_state, end, undone) => {
        const name = bundled[3];
        await prisma.$executeRaw`UPDATE "_prisma_migrations"
            SET finished_at = ${end}, rolled_back_at = ${undone}
            WHERE migration_name = ${name}`;
        await expect(findPendingMigrations(bundled)).resolves.toEqual([name]);
        await prisma.$executeRaw`UPDATE "_prisma_migrations"
            SET finished_at = now(), rolled_back_at = NULL
            WHERE migration_name = ${name}`;
    });

    it("accepts a schema without a migration history", async () => {
        await prisma.$executeRaw`DROP TABLE "_prisma_migrations"`;
        await expect(findPendingMigrations(bundled)).resolves.toEqual([]);
    });
});
