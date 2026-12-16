import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const adapterOptions = jest.fn();
jest.mock("@prisma/adapter-pg", () => ({
    PrismaPg: jest.fn((options) => adapterOptions(options)),
}));
jest.mock("@prisma/client", () => ({
    PrismaClient: jest.fn(() => ({ $on: jest.fn() })),
    Prisma: {},
}));

function prepareStartup(entry: string, role?: string): void {
    const env: NodeJS.ProcessEnv = {
        NODE_ENV: "test",
        LOG_LEVEL: "silent",
        MUSIC_PATH: "/music",
        REDIS_URL: "redis://localhost:6379",
        SESSION_SECRET: "s".repeat(32),
        INTERNAL_API_SECRET: "i".repeat(32),
        SETTINGS_ENCRYPTION_KEY: "k".repeat(32),
        POSTGRES_USER: "fixture",
        POSTGRES_PASSWORD: "p".repeat(12),
        POSTGRES_HOST: "db.example",
        POSTGRES_PORT: "5432",
        POSTGRES_DB: "test",
    };
    if (role) env.BACKEND_PROCESS_ROLE = role;
    jest.replaceProperty(process, "env", env);
    jest.replaceProperty(process, "argv", [process.execPath, entry]);
    jest.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("Unexpected startup validation error");
    });
}

describe("backend startup configuration", () => {
    let directory: string;

    beforeEach(() => {
        jest.resetModules();
        directory = mkdtempSync(join(tmpdir(), "soundspan-role-"));
        jest.spyOn(process, "cwd").mockReturnValue(directory);
        writeFileSync(
            join(directory, ".env"),
            [
                "BACKEND_PROCESS_ROLE=api",
                "DATABASE_POOL_SIZE=6",
                "DATABASE_POOL_TIMEOUT=18",
                "WORKER_HEALTH_PORT=3021",
            ].join("\n"),
        );
    });

    afterEach(() => {
        jest.restoreAllMocks();
        rmSync(directory, { recursive: true, force: true });
    });

    it.each([
        ["dist/index.js", undefined, "api"],
        ["dist/worker.js", "worker", "worker"],
    ] as const)(
        "loads dotenv before constructing the %s client",
        async (entry, role, expected) => {
            prepareStartup(entry, role);
            const { config } = await import("../../config");
            const { processRuntime } = await import("../processRuntime");
            await import("../../utils/db");
            expect(processRuntime).toMatchObject({
                role: expected,
                workerHealthPort: 3021,
            });
            expect(Object.isFrozen(processRuntime)).toBe(true);
            expect(adapterOptions).toHaveBeenCalledTimes(1);
            const [options] = adapterOptions.mock.calls[0];
            expect(options.max).toBe(6);
            expect(options.connectionTimeoutMillis).toBe(18_000);
            expect(
                Boolean(config.databaseUrl) &&
                    options.connectionString === config.databaseUrl,
            ).toBe(true);
        },
    );
});
