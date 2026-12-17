import { monitorDatabase } from "../queryMonitor";

function capture(enabled: boolean) {
    const on = jest.fn();
    const log = { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
    monitorDatabase({ $on: on }, log, enabled);
    const handlers = new Map(
        on.mock.calls.map(([level, handler]) => [level, handler]),
    );
    return { handlers, log };
}

describe("database query diagnostics", () => {
    it("does not listen for query payloads without explicit opt-in", () => {
        const { handlers } = capture(false);
        expect(handlers.has("query")).toBe(false);
        expect(handlers.size).toBe(2);
    });

    it("emits one duration per query, warning only above 100 ms", () => {
        const { handlers, log } = capture(true);
        const query = handlers.get("query");
        const data = {
            query: " SELECT  *\nFROM songs WHERE id = $1 ",
            params: "private-params",
            target: "private-target",
        };
        query({ ...data, duration: 100 });
        query({ ...data, duration: 101 });
        expect(log.debug.mock.calls).toEqual([
            ["Database query completed", { durationMs: 100 }],
        ]);
        expect(log.warn.mock.calls).toEqual([
            [
                "Slow database query",
                { durationMs: 101, query: "SELECT * FROM songs WHERE id = $1" },
            ],
        ]);
        expect(JSON.stringify(log.warn.mock.calls)).not.toContain(
            "private-params",
        );
        expect(log.error).not.toHaveBeenCalled();
    });

    it.each([NaN, Infinity, -1, "private-duration", null, undefined])(
        "drops invalid timing %p",
        (duration) => {
            const { handlers, log } = capture(true);
            handlers.get("query")({ duration });
            expect(log.debug).not.toHaveBeenCalled();
            expect(log.warn.mock.calls).toEqual([
                ["Invalid database query timing"],
            ]);
        },
    );
});

it("bounds event messages and slow SQL without forwarding parameters", () => {
    const { handlers, log } = capture(true);
    handlers.get("error")({ message: "x".repeat(501), target: "engine" });
    handlers.get("query")({
        duration: 101,
        query: "x".repeat(2001),
        params: "private-params",
    });
    expect(log.error).toHaveBeenCalledWith("Database operation failed", {
        message: "x".repeat(500),
        target: "engine",
    });
    expect(log.warn).toHaveBeenCalledWith("Slow database query", {
        durationMs: 101,
        query: "x".repeat(2000),
    });
});

it.each(["error", "warn"] as const)(
    "masks quoted values on %s events",
    (level) => {
        const { handlers, log } = capture(false);
        handlers.get(level)({
            message: "Rejected 'private' and \"other\"",
            target: "engine",
        });
        expect(log[level]).toHaveBeenCalledWith(expect.any(String), {
            message: "Rejected '[value]' and \"[value]\"",
            target: "engine",
        });
    },
);
