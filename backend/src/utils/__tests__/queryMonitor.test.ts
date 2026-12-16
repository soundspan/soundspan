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
            query: "private-query",
            params: "private-params",
            target: "private-target",
        };
        query({ ...data, duration: 100 });
        query({ ...data, duration: 101 });
        expect(log.debug.mock.calls).toEqual([
            ["Database query completed", { durationMs: 100 }],
        ]);
        expect(log.warn.mock.calls).toEqual([
            ["Slow database query", { durationMs: 101 }],
        ]);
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
