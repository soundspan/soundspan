import { ListenerCredentials } from "../listenerCredentials";

describe("listener credential ordering", () => {
    it.each(["disconnect", "replace"])(
        "signals only outstanding reads on %s",
        async (action) => {
            const credentials = new ListenerCredentials(() => 0, 2);
            const signals: AbortSignal[] = [];
            let finish!: () => void;
            const pending = new Promise<void>((done) => {
                finish = done;
            });
            const read = (id: string) =>
                credentials.read(id, async (_current, signal) => {
                    signals.push(signal);
                    await pending;
                    return id;
                });
            const earlier = await credentials.read(
                "a",
                async (_current, signal) => signal,
            );
            const replies = [read("a"), read("b"), read("a")];
            if (action === "disconnect")
                await credentials.clear("a", async () => undefined);
            else
                await credentials.authorize("a", (attempt) =>
                    attempt.install(async () => true),
                );
            finish();
            expect(await Promise.all(replies)).toEqual([null, "b", null]);
            expect(signals.map((signal) => signal?.aborted)).toEqual([
                true,
                false,
                true,
            ]);
            expect(earlier?.aborted).toBe(false);
        },
    );

    it("discards a retired resource only after it arrives and keeps a different listener active", async () => {
        const credentials = new ListenerCredentials(() => 0, 2);
        let resolve!: (value: string) => void;
        const result = new Promise<string>((complete) => {
            resolve = complete;
        });
        const release = jest.fn();
        const first = credentials.read("a", () => result, release);
        const second = credentials.read("b", () => result, release);
        await credentials.clear("a", async () => undefined);
        expect(release).not.toHaveBeenCalled();
        resolve("resource");
        expect(await first).toBeNull();
        expect(await second).toBe("resource");
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith("resource");
    });

    it("expires both successful and failed restores without retaining every listener", async () => {
        let now = 0;
        const credentials = new ListenerCredentials(() => now, 2);
        const recover = jest.fn().mockResolvedValue(true);
        const missing = jest.fn().mockResolvedValue(false);
        expect(await credentials.ensure("a", recover)).toBe(true);
        expect(await credentials.ensure("b", missing)).toBe(false);
        now = 14999;
        expect(await credentials.ensure("b", missing)).toBe(false);
        expect(missing).toHaveBeenCalledTimes(1);
        now = 15000;
        expect(await credentials.ensure("b", recover)).toBe(true);
        now = 59999;
        expect(await credentials.ensure("a", recover)).toBe(true);
        expect(recover).toHaveBeenCalledTimes(2);
        now = 60000;
        expect(await credentials.ensure("a", missing)).toBe(false);
        expect(await credentials.ensure("c", recover)).toBe(true);
        expect(await credentials.ensure("b", missing)).toBe(false);
        expect(missing).toHaveBeenCalledTimes(3);
    });

    it("keeps provider instances independent and drops only the affected listener", async () => {
        const first = new ListenerCredentials(() => 0, 2);
        const second = new ListenerCredentials(() => 0, 2);
        const connected = jest.fn().mockResolvedValue(true);
        const missing = jest.fn().mockResolvedValue(false);
        await first.ensure("a", connected);
        await first.ensure("b", connected);
        expect(await second.ensure("a", missing)).toBe(false);
        first.invalidate("a");
        expect(await first.ensure("b", missing)).toBe(true);
        expect(await first.ensure("a", missing)).toBe(false);
        expect(missing).toHaveBeenCalledTimes(2);
    });

    it("retires a queued authorization between two disconnects", async () => {
        const credentials = new ListenerCredentials(() => 0, 2);
        let done!: () => void;
        const pending = new Promise<void>((resolve) => {
            done = resolve;
        });
        const clear = jest.fn().mockReturnValue(pending);
        const install = jest.fn().mockResolvedValue(true);
        const first = credentials.clear("a", clear);
        const save = credentials.authorize("a", (attempt) =>
            attempt.install(install),
        );
        const second = credentials.clear("a", clear);
        done();
        const [, saved] = await Promise.all([first, save, second]);
        expect(saved).toBe(false);
        expect(install).not.toHaveBeenCalled();
        expect(clear).toHaveBeenCalledTimes(1);
        expect(await credentials.ensure("a", async () => true)).toBe(false);
    });

    it("runs only one disconnect and delays the next login until it finishes", async () => {
        const credentials = new ListenerCredentials(() => 0, 2);
        let done!: () => void;
        const pending = new Promise<void>((resolve) => {
            done = resolve;
        });
        const clear = jest.fn().mockReturnValue(pending);
        const install = jest.fn().mockResolvedValue(true);
        const first = credentials.clear("a", clear);
        const second = credentials.clear("a", clear);
        const save = credentials.authorize("a", (attempt) =>
            attempt.install(install),
        );
        await Promise.resolve();
        const started = install.mock.calls.length;
        done();
        await Promise.all([first, second, save]);
        expect(started).toBe(0);
        expect(clear).toHaveBeenCalledTimes(1);
        expect(install).toHaveBeenCalledTimes(1);
        expect(await credentials.ensure("a", async () => false)).toBe(true);
    });
});
