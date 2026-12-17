import { inspect } from "node:util";
import type { Client } from "pg";
import {
    applyScaleMigrations,
    createScaleDatabase,
    dropScaleDatabase,
} from "./scaleTestDatabase";

const url = process.env.INTEGRATION_DATABASE_URL;
const name = process.env.VIBE_INTEGRATION_DATABASE;
const suite = url && name ? describe : describe.skip;
const marker = "synthetic-feed-reference";

function recordDiagnostics(development: boolean) {
    const result = {
        leaked: false,
        rawSql: false,
        duration: false,
        failed: false,
        classified: false,
    };
    const record = (...args: unknown[]) => {
        const line = inspect(args, { depth: 6 });
        const allowSql =
            development &&
            args[0] === "%s" &&
            args[1] === "[WARN] [Database] Slow database query";
        result.leaked ||= line.includes(marker);
        result.rawSql ||=
            /prisma:query|prisma:error|Invalid .*invocation/i.test(line) ||
            (!allowSql && /SELECT\s/i.test(line));
        result.duration ||= line.includes("durationMs");
        result.failed ||= line.includes("Database operation failed");
        result.classified ||= line.includes("PrismaClientValidationError");
    };
    for (const level of ["info", "debug", "warn", "error", "log"] as const) {
        jest.spyOn(console, level).mockImplementation(record);
    }
    return result;
}

async function exerciseClient(development: boolean) {
    jest.replaceProperty(process, "env", {
        ...process.env,
        NODE_ENV: development ? "development" : "production",
        LOG_QUERIES: "true",
        LOG_LEVEL: "debug",
    });
    const result = recordDiagnostics(development);
    await jest.isolateModulesAsync(async () => {
        const { prisma } = await import("../src/utils/db");
        try {
            const { logger } = await import("../src/utils/logger");
            const where = { feedUrl: "https://media.invalid/" + marker };
            const row = await prisma.podcast.findUnique({
                where,
                select: { id: true },
            });
            expect(row === null).toBe(true);
            const failed = await prisma.podcast
                .findUnique({ where, select: { id: false } })
                .then(
                    () => false,
                    (error: unknown) => {
                        logger.child("Podcast").error("Read failed", { error });
                        logger.error("Lookup failed", error);
                        return true;
                    },
                );
            expect(failed).toBe(true);
        } finally {
            await prisma.$disconnect();
        }
    });
    return result;
}

suite("runtime database log privacy", () => {
    let admin: Client | undefined;
    beforeAll(async () => {
        if (!url || !name) throw new Error("Missing disposable database");
        admin = await createScaleDatabase(url, name);
        await applyScaleMigrations(process.env.DATABASE_URL!);
    });
    afterEach(() => jest.restoreAllMocks());
    afterAll(async () => {
        if (admin && name) await dropScaleDatabase(admin, name);
    });

    it("keeps a validation failure private in production even with query logging requested", async () => {
        const result = await exerciseClient(false);
        expect(result).toEqual({
            leaked: false,
            rawSql: false,
            duration: false,
            failed: true,
            classified: true,
        });
    });

    it("reports timings in development, SQL only for slow queries, and never arguments", async () => {
        const result = await exerciseClient(true);
        expect(result).toEqual({
            leaked: false,
            rawSql: false,
            duration: true,
            failed: true,
            classified: true,
        });
    });
});
