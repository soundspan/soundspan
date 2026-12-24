const mockQueryRaw = jest.fn();
const mockReaddir = jest.fn();
const mockLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    child: () => mockLogger,
};
jest.mock("../db", () => ({ prisma: { $queryRaw: mockQueryRaw } }));
jest.mock("../logger", () => ({ logger: mockLogger }));
jest.mock("node:fs/promises", () => ({ readdir: mockReaddir }));

import {
    PendingMigrationsError,
    waitForMigrations,
} from "../migrationReadiness";

const bundled = ["20260101000000_first", "20260201000000_second"];
const running = () => false;

/** Each poll reads the tables, then the finished migrations when a history exists. */
function poll(finished: string[] | null, schema = true) {
    mockQueryRaw.mockResolvedValueOnce([
        { history: finished !== null, schema },
    ]);
    if (finished)
        mockQueryRaw.mockResolvedValueOnce(
            finished.map((migration_name) => ({ migration_name })),
        );
}

describe("waitForMigrations", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        mockQueryRaw.mockReset();
        mockReaddir.mockResolvedValue([
            { name: "migration_lock.toml", isDirectory: () => false },
            ...bundled.map((name) => ({ name, isDirectory: () => true })),
        ]);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("returns at once when the database has every bundled migration", async () => {
        poll([...bundled, "20260301000000_from_a_newer_release"]);
        await waitForMigrations(running);
        expect(mockQueryRaw).toHaveBeenCalledTimes(2);
        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    it("waits for a pending migration that is older than the last applied one", async () => {
        poll([bundled[1]]);
        poll(bundled);
        const done = jest.fn();
        const wait = waitForMigrations(running).then(done);
        await jest.advanceTimersByTimeAsync(1_999);
        expect(done).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        await wait;
        expect(done).toHaveBeenCalled();
    });

    it("waits through a first start and a failed lookup", async () => {
        poll(null, false);
        mockQueryRaw.mockRejectedValueOnce(new Error("private-marker"));
        poll(bundled);
        const wait = waitForMigrations(running);
        await jest.advanceTimersByTimeAsync(4_000);
        await wait;
        expect(mockQueryRaw).toHaveBeenCalledTimes(4);
        expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(
            "private-marker",
        );
    });

    it("does not wait for a schema that has no migration history", async () => {
        poll(null, true);
        await waitForMigrations(running);
        expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    });

    it("fails after 15 minutes and names the first pending migration", async () => {
        mockQueryRaw.mockResolvedValue([{ history: false, schema: false }]);
        const wait = waitForMigrations(running).catch((error) => error);
        await jest.advanceTimersByTimeAsync(15 * 60_000);
        const error = await wait;
        expect(error).toBeInstanceOf(PendingMigrationsError);
        expect(error.message).toContain(bundled[0]);
        // The first line and one every 30 seconds, not one for each poll.
        expect(mockLogger.info).toHaveBeenCalledTimes(30);
    });

    it("stops when the process shuts down", async () => {
        mockQueryRaw.mockResolvedValue([{ history: false, schema: false }]);
        let stopped = false;
        const wait = waitForMigrations(() => stopped);
        await jest.advanceTimersByTimeAsync(2_000);
        stopped = true;
        await jest.advanceTimersByTimeAsync(2_000);
        await wait;
    });
});
