/** One entry for each poll: finished migrations, a database without a history, or an error. */
type Poll = string[] | "unmanaged" | "empty" | Error;
const mockPolls: Poll[] = [];
let mockLastPoll: Poll = "empty";
const mockTransaction = jest.fn(
    async (read: (tx: unknown) => Promise<unknown>, _options: object) => {
        const state = mockPolls.shift() ?? mockLastPoll;
        if (state instanceof Error) throw state;
        return read({
            $queryRaw: async (sql: TemplateStringsArray) => {
                const text = sql.join("?");
                if (text.includes("set_config")) return [];
                if (text.includes("to_regclass"))
                    return [
                        {
                            history: Array.isArray(state),
                            schema: state !== "empty",
                        },
                    ];
                return (state as string[]).map((migration_name) => ({
                    migration_name,
                }));
            },
        });
    },
);
const mockReaddir = jest.fn();
const mockLogger = {
    info: jest.fn(),
    child: () => mockLogger,
};
jest.mock("../db", () => ({ prisma: { $transaction: mockTransaction } }));
jest.mock("../prismaClientFactory", () => ({
    databaseSchema: () => "public",
}));
jest.mock("../logger", () => ({ logger: mockLogger }));
jest.mock("node:fs/promises", () => ({ readdir: mockReaddir }));

import {
    PendingMigrationsError,
    waitForMigrations,
} from "../migrationReadiness";

const bundled = ["20260101000000_first", "20260201000000_second"];
const running = () => false;

describe("waitForMigrations", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        mockPolls.length = 0;
        mockLastPoll = "empty";
        mockReaddir.mockResolvedValue([
            { name: "migration_lock.toml", isDirectory: () => false },
            ...bundled.map((name) => ({ name, isDirectory: () => true })),
        ]);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("returns at once when the database has every bundled migration", async () => {
        mockPolls.push([...bundled, "20260301000000_from_a_newer_release"]);
        await waitForMigrations(running);
        expect(mockTransaction).toHaveBeenCalledTimes(1);
        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it("waits for a pending migration that is older than the last applied one", async () => {
        mockPolls.push([bundled[1]], bundled);
        const done = jest.fn();
        const wait = waitForMigrations(running).then(done);
        await jest.advanceTimersByTimeAsync(1_999);
        expect(done).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await wait;
        expect(done).toHaveBeenCalled();
    });

    it("waits through a first start and a failed lookup", async () => {
        mockPolls.push("empty", new Error("private-marker"), bundled);
        const wait = waitForMigrations(running);
        await jest.advanceTimersByTimeAsync(2_000 + 30_000);
        await wait;
        expect(mockTransaction).toHaveBeenCalledTimes(3);
    });

    it("does not wait for a schema that has no migration history", async () => {
        mockPolls.push("unmanaged");
        await waitForMigrations(running);
        expect(mockTransaction).toHaveBeenCalledTimes(1);
    });

    it("bounds each lookup, so a blocked query cannot stop the deadline", async () => {
        mockPolls.push(bundled);
        await waitForMigrations(running);
        expect(mockTransaction).toHaveBeenCalledWith(expect.any(Function), {
            maxWait: 5_000,
            timeout: 5_000,
        });
    });

    it.each([
        ["empty" as const, bundled[0]],
        [
            Object.assign(new Error("private-marker"), {
                name: "PrismaClientKnownRequestError",
                code: "P2010",
            }),
            "cannot be read (P2010)",
        ],
    ])("fails after 15 minutes and names the cause", async (state, cause) => {
        mockLastPoll = state;
        const wait = waitForMigrations(running).catch((error) => error);
        await jest.advanceTimersByTimeAsync(15 * 60_000);
        const error = await wait;
        expect(error).toBeInstanceOf(PendingMigrationsError);
        expect(error.message).toContain(cause);
        // The first line and one every 30 seconds, not one for each poll.
        expect(mockLogger.info).toHaveBeenCalledTimes(30);
        // The database client logs each failure, so failures are also rare.
        if (state instanceof Error)
            expect(mockTransaction).toHaveBeenCalledTimes(31);
        expect(
            JSON.stringify(mockLogger.info.mock.calls) + error.message,
        ).not.toContain("private-marker");
    });

    it("stops when the process shuts down", async () => {
        let stopped = false;
        const wait = waitForMigrations(() => stopped);
        await jest.advanceTimersByTimeAsync(2_000);
        stopped = true;
        await jest.advanceTimersByTimeAsync(2_000);
        await wait;
    });
});
