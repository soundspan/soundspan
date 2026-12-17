describe("db connection pool config", () => {
    const originalEnv = process.env;
    const originalArgv = process.argv;

    afterEach(() => {
        process.env = originalEnv;
        process.argv = originalArgv;
        jest.resetModules();
        jest.clearAllMocks();
        jest.unmock("@prisma/client");
        jest.unmock("@prisma/adapter-pg");
    });

    interface Settings {
        role?: string;
        argv1?: string;
        poolSize?: string;
        poolTimeout?: string;
        databaseUrl?: string;
        nodeEnv?: string;
        logQueries?: string;
    }

    function useEnvironment(options: Settings) {
        process.env = { ...originalEnv };
        process.argv = [...originalArgv];
        const overrides = {
            BACKEND_PROCESS_ROLE: options.role,
            DATABASE_POOL_SIZE: options.poolSize,
            DATABASE_POOL_TIMEOUT: options.poolTimeout,
            NODE_ENV: options.nodeEnv,
            LOG_QUERIES: options.logQueries,
        };
        for (const [key, value] of Object.entries(overrides)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        process.env.DATABASE_URL =
            options.databaseUrl ?? "postgresql://db.example:5432/soundspan";
        process.argv[1] = options.argv1 ?? "/app/dist/index.js";
    }

    function mockDatabase() {
        const on = jest.fn();
        const prismaClientCtor = jest
            .fn()
            .mockImplementation((opts: unknown) => ({
                __opts: opts,
                $on: on,
            }));
        const prismaPgCtor = jest
            .fn()
            .mockImplementation((config: unknown) => ({
                __config: config,
            }));
        const logger = {
            info: jest.fn(),
            warn: jest.fn(),
            debug: jest.fn(),
            error: jest.fn(),
            child: jest.fn().mockReturnThis(),
        };

        jest.doMock("@prisma/client", () => ({
            PrismaClient: prismaClientCtor,
            Prisma: {},
        }));
        jest.doMock("@prisma/adapter-pg", () => ({
            PrismaPg: prismaPgCtor,
        }));
        jest.doMock("../logger", () => ({ logger }));
        return { prismaClientCtor, prismaPgCtor, logger, on };
    }

    function loadDbModule(options: Settings) {
        useEnvironment(options);
        const mocks = mockDatabase();
        require("../db");
        return mocks;
    }

    it("uses worker-default pool when role is inferred from worker entrypoint", () => {
        const { prismaClientCtor, prismaPgCtor, logger } = loadDbModule({
            argv1: "/app/dist/worker.js",
        });

        const poolConfig = prismaPgCtor.mock.calls[0][0];
        expect(poolConfig.max).toBe(4);
        expect(poolConfig.connectionTimeoutMillis).toBe(30_000);

        const prismaOptions = prismaClientCtor.mock.calls[0][0];
        expect(prismaOptions.adapter).toBe(prismaPgCtor.mock.results[0].value);
        expect(logger.info).toHaveBeenCalledWith(
            expect.stringContaining("role=worker"),
        );
    });

    it.each([
        ["/app/dist/index.js", undefined, "all", 12],
        ["/app/src/index.ts", "", "all", 12],
        ["/app/dist/index.js", "  API ", "api", 8],
        ["/app/src/index.ts", "all", "all", 12],
        ["/app/dist/worker.js", "worker", "worker", 4],
        ["/app/src/worker.ts", undefined, "worker", 4],
        ["worker.js", "ALL", "all", 12],
        ["C:\\app\\dist\\worker.js", "bad", "worker", 4],
        ["/app/dist/nonworker.js", undefined, "all", 12],
    ] as const)(
        "resolves %s with %s to %s",
        (argv1, role, expectedRole, max) => {
            const { prismaPgCtor, logger } = loadDbModule({ argv1, role });
            expect(prismaPgCtor).toHaveBeenCalledTimes(1);
            expect(prismaPgCtor.mock.calls[0][0]).toMatchObject({
                max,
                connectionTimeoutMillis: 30_000,
            });
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining("role=" + expectedRole),
            );
        },
    );

    it("warns on invalid role without logging the value and defaults to combined", () => {
        const { prismaPgCtor, logger } = loadDbModule({
            role: "bogus\nspoof",
            argv1: "/app/dist/index.js",
        });

        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("Invalid BACKEND_PROCESS_ROLE"),
        );
        const poolConfig = prismaPgCtor.mock.calls[0][0];
        expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("spoof");
        expect(poolConfig.max).toBe(12);
        expect(poolConfig.connectionTimeoutMillis).toBe(30_000);
    });

    it.each(["11junk", "7.5", "1e3", "9007199254740992"])(
        "uses safe defaults for malformed pool settings %s",
        (input) => {
            const { prismaPgCtor, logger } = loadDbModule({
                role: "api",
                poolSize: input,
                poolTimeout: input,
            });
            expect(prismaPgCtor.mock.calls[0][0]).toMatchObject({
                max: 8,
                connectionTimeoutMillis: 30_000,
            });
            expect(logger.info).toHaveBeenCalledWith(
                expect.stringContaining("role-default(api)"),
            );
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining("DATABASE_POOL_SIZE"),
            );
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining("DATABASE_POOL_TIMEOUT"),
            );
            expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(input);
        },
    );

    it.each(["0", "-3"])(
        "preserves the one connection floor for a limit of %s",
        (poolSize) => {
            const { prismaPgCtor } = loadDbModule({ poolSize });
            expect(prismaPgCtor.mock.calls[0][0]).toMatchObject({ max: 1 });
        },
    );

    it.each(["0", "-1"])(
        "rejects a nonpositive pool timeout of %s",
        (poolTimeout) => {
            expect(() => loadDbModule({ poolTimeout })).toThrow(
                /poolTimeoutSeconds|DATABASE_POOL_TIMEOUT/,
            );
        },
    );

    it("does not pass an overflowing millisecond timeout to the driver", () => {
        const { prismaPgCtor, logger } = loadDbModule({
            poolTimeout: "2147484",
        });
        expect(prismaPgCtor.mock.calls[0][0].connectionTimeoutMillis).toBe(
            30_000,
        );
        expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining("DATABASE_POOL_TIMEOUT"),
        );
    });

    it.each([
        ["development", "true", true],
        ["development", "false", false],
        ["production", "true", false],
        [undefined, "true", false],
    ] as const)(
        "limits query logs to explicit development opt-in (%s, %s)",
        (nodeEnv, logQueries, enabled) => {
            const { prismaClientCtor, on } = loadDbModule({
                nodeEnv,
                logQueries,
            });
            const levels = enabled
                ? ["error", "warn", "query"]
                : ["error", "warn"];
            expect(prismaClientCtor.mock.calls[0][0].log).toEqual(
                levels.map((level) => ({ emit: "event", level })),
            );
            expect(on.mock.calls.map(([level]) => level)).toEqual(levels);
        },
    );

    it.each(["api", "worker", "all"])(
        "keeps %s database warnings and errors free of query data",
        (role) => {
            const { on, logger } = loadDbModule({ role });
            const payload = {
                message:
                    "Invalid `prisma.user.create()` invocation:\n\n{ password: private-invocation }\n\nUnique   constraint failed",
                params: "private-marker",
                target: "engine",
            };
            const events = new Map(
                on.mock.calls.map(([name, handler]) => [name, handler]),
            );
            events.get("error")(payload);
            events.get("warn")(payload);
            expect(logger.error.mock.calls).toEqual([
                [
                    "Database operation failed",
                    { target: "engine", message: "Unique constraint failed" },
                ],
            ]);
            expect(logger.warn.mock.calls).toEqual([
                [
                    "Database client warning",
                    { target: "engine", message: "Unique constraint failed" },
                ],
            ]);
        },
    );

    it("respects explicit pool overrides and passes DATABASE_URL through untouched", () => {
        const { prismaPgCtor } = loadDbModule({
            role: "worker",
            poolSize: "9",
            poolTimeout: "15",
            databaseUrl:
                "postgresql://soundspan:secret@db.example:5432/soundspan?sslmode=require",
        });

        const poolConfig = prismaPgCtor.mock.calls[0][0];
        expect(poolConfig.connectionString).toBe(
            "postgresql://soundspan:secret@db.example:5432/soundspan?sslmode=require",
        );
        expect(poolConfig.max).toBe(9);
        expect(poolConfig.connectionTimeoutMillis).toBe(15_000);
    });

    it("passes the DATABASE_URL schema to the Prisma pg adapter", () => {
        const { prismaPgCtor } = loadDbModule({
            databaseUrl:
                "postgresql://soundspan:secret@db.example:5432/soundspan?schema=tenant_a&sslmode=require",
        });

        expect(prismaPgCtor.mock.calls[0][1]).toEqual({ schema: "tenant_a" });
    });

    it("falls back to role=all defaults when entrypoint inference is unknown", () => {
        const { prismaPgCtor, logger } = loadDbModule({
            argv1: "/app/dist/custom-entry.js",
        });

        const poolConfig = prismaPgCtor.mock.calls[0][0];
        expect(poolConfig.max).toBe(12);
        expect(logger.info).toHaveBeenCalledWith(
            expect.stringContaining("role=all"),
        );
    });

    it("does not smuggle pool sizing into the connection string", () => {
        const { prismaPgCtor } = loadDbModule({});

        const poolConfig = prismaPgCtor.mock.calls[0][0];
        expect(poolConfig.connectionString).toBe(
            "postgresql://db.example:5432/soundspan",
        );
        expect(poolConfig.connectionString).not.toContain("connection_limit");
        expect(poolConfig.connectionString).not.toContain("pool_timeout");
    });
});
