import type { Client } from "pg";
import { prisma } from "../src/utils/db";
import { createDependencyReadinessTracker } from "../src/utils/dependencyReadiness";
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

    it("reads the schema of the connection, not public", async () => {
        const url = new URL(process.env.DATABASE_URL ?? "");
        url.searchParams.set("schema", "Tenant one");
        const original = process.env.DATABASE_URL;
        process.env.DATABASE_URL = url.toString();
        try {
            // Public still has the full history. This schema starts empty.
            await prisma.$executeRaw`CREATE SCHEMA "Tenant one"`;
            await expect(findPendingMigrations(bundled)).resolves.toEqual(
                bundled,
            );
            await prisma.$executeRaw`CREATE TABLE "Tenant one"."_prisma_migrations"
                AS TABLE public."_prisma_migrations"`;
            await prisma.$executeRaw`DELETE FROM "Tenant one"."_prisma_migrations"
                WHERE migration_name = ${bundled[5]}`;
            await expect(findPendingMigrations(bundled)).resolves.toEqual([
                bundled[5],
            ]);
        } finally {
            process.env.DATABASE_URL = original;
        }
        await expect(findPendingMigrations(bundled)).resolves.toEqual([]);
    });

    it("gives up on a locked history instead of hanging", async () => {
        const lookup = prisma.$transaction(
            async (tx) => {
                await tx.$executeRaw`LOCK TABLE "_prisma_migrations" IN ACCESS EXCLUSIVE MODE`;
                return findPendingMigrations(bundled).catch(() => "failed");
            },
            { timeout: 20_000 },
        );
        await expect(lookup).resolves.toBe("failed");
    }, 25_000);

    it("reports a reachable database as ready", async () => {
        const { postgres } =
            await createDependencyReadinessTracker("test").probe(true);
        // A skipped probe is also ok, but has no latency.
        expect(postgres).toEqual({
            ok: true,
            error: null,
            latencyMs: expect.any(Number),
        });
    });

    it("accepts a schema without a migration history", async () => {
        await prisma.$executeRaw`DROP TABLE "_prisma_migrations"`;
        await expect(findPendingMigrations(bundled)).resolves.toEqual([]);
    });
});
