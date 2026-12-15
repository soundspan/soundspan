import type { PrismaPg } from "@prisma/adapter-pg";

const prismaClientConstructor = jest.fn();

jest.mock("@prisma/client", () => ({
    Prisma: {},
    PrismaClient: class {
        constructor(...args: unknown[]) {
            prismaClientConstructor(...args);
        }
    },
}));

import { createPrismaClient } from "../prismaClientFactory";

interface PgPoolOptions {
    connectionString?: string;
    keepAlive?: boolean;
    keepAliveInitialDelayMillis?: number;
    max?: number;
    connectionTimeoutMillis?: number;
}

/**
 * Builds the REAL PrismaPg adapter through the factory and returns the pg
 * pool options it hands to pg.Pool. connect() constructs the pool lazily,
 * so no database connection is opened.
 */
async function poolOptionsFor(
    options: Parameters<typeof createPrismaClient>[0],
): Promise<{ poolOptions: PgPoolOptions; adapterFactory: PrismaPg }> {
    createPrismaClient(options);
    const clientArgs = prismaClientConstructor.mock.calls.at(-1)?.[0] as {
        adapter: PrismaPg;
    };
    const adapterFactory = clientArgs.adapter;
    const adapter = await adapterFactory.connect();
    const pool = adapter.underlyingDriver() as unknown as {
        options: PgPoolOptions;
    };
    const poolOptions = pool.options;
    await adapter.dispose();
    return { poolOptions, adapterFactory };
}

describe("createPrismaClient", () => {
    beforeEach(() => {
        prismaClientConstructor.mockClear();
    });

    it("enables TCP keepalive on the pg pool", async () => {
        const { poolOptions } = await poolOptionsFor({
            databaseUrl: "postgresql://u:p@db:5432/app",
        });

        expect(poolOptions.keepAlive).toBe(true);
        expect(poolOptions.keepAliveInitialDelayMillis).toBe(10_000);
    });

    it("applies pool sizing and schema options", async () => {
        const { poolOptions, adapterFactory } = await poolOptionsFor({
            databaseUrl: "postgresql://u:p@db:5432/app?schema=tenant",
            connectionLimit: 12,
            poolTimeoutSeconds: 20,
        });

        expect(poolOptions.max).toBe(12);
        expect(poolOptions.connectionTimeoutMillis).toBe(20_000);
        expect(
            (adapterFactory as unknown as { options?: { schema?: string } })
                .options?.schema,
        ).toBe("tenant");
    });

    it("rejects invalid pool bounds", () => {
        expect(() => createPrismaClient({ connectionLimit: 0 })).toThrow(
            "connectionLimit must be >= 1",
        );
        expect(() => createPrismaClient({ poolTimeoutSeconds: 0 })).toThrow(
            "poolTimeoutSeconds must be > 0",
        );
    });

    it.each([
        Number.NaN,
        Number.POSITIVE_INFINITY,
        1.5,
        Number.MAX_SAFE_INTEGER + 1,
    ])("rejects a non-integer or unsafe pool setting %s", (value) => {
        expect(() => createPrismaClient({ connectionLimit: value })).toThrow(
            /connectionLimit/,
        );
        expect(() => createPrismaClient({ poolTimeoutSeconds: value })).toThrow(
            /poolTimeoutSeconds/,
        );
        expect(prismaClientConstructor).not.toHaveBeenCalled();
    });

    it("bounds driver timeouts to the Node timer range", async () => {
        const { poolOptions } = await poolOptionsFor({
            poolTimeoutSeconds: 2_147_483,
        });
        expect(poolOptions.connectionTimeoutMillis).toBe(2_147_483_000);
        expect(() =>
            createPrismaClient({ poolTimeoutSeconds: 2_147_484 }),
        ).toThrow(/poolTimeoutSeconds/);
    });

    it("reads a script-provided database URL at construction, respecting explicit options", async () => {
        const url = "postgresql://db.example:5432/app?schema=batch";
        const env = jest.replaceProperty(process, "env", {
            ...process.env,
            DATABASE_URL: url,
        });
        try {
            const first = await poolOptionsFor({});
            const second = await poolOptionsFor({
                databaseUrl: "postgresql://db.example:5432/app?schema=isolated",
            });
            expect(first.poolOptions.connectionString).toBe(url);
            expect(second.poolOptions.connectionString).toContain(
                "schema=isolated",
            );
        } finally {
            env.restore();
        }
    });
});
