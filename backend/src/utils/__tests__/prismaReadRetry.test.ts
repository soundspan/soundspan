import { createPrismaRetryProxy as discover } from "../../services/discoverWeekly/state";
import { createPrismaRetryProxy as spotify } from "../../services/spotifyImport/state";

const mockConnect = jest.fn(async () => undefined);
jest.mock("../db", () => ({ prisma: { $connect: () => mockConnect() } }));
jest.mock("../redis", () => ({ redisClient: {} }));
jest.mock("../logger", () => ({
    logger: { child: () => ({ warn: jest.fn() }) },
}));

describe.each([
    ["Discover", discover],
    ["Spotify", spotify],
] as const)("%s Prisma retries", (name, wrap) => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockConnect.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it.each([
        "create",
        "createMany",
        "update",
        "updateMany",
        "upsert",
        "delete",
        "deleteMany",
        "unknown",
    ])("does not replay %s after losing the reply", async (method) => {
        const failure = new Error("Connection reset");
        const operation = jest.fn().mockRejectedValue(failure);
        const client = wrap({ track: { [method]: operation } }, name);
        const rejected = expect(client.track[method]()).rejects.toBe(failure);
        await jest.advanceTimersByTimeAsync(800);
        await rejected;
        expect(operation).toHaveBeenCalledTimes(1);
        expect(mockConnect).not.toHaveBeenCalled();
    });

    it("binds the model receiver and shares one read across observers", async () => {
        let calls = 0;
        const target = {
            name,
            async findUnique(id: string) {
                calls++;
                if (calls === 1) throw new Error("Connection reset");
                return [this === target, this.name, id];
            },
        };
        const client = wrap({ track: target }, name);
        const lookup = client.track.findUnique("id");
        const seen = Promise.all([
            lookup,
            lookup.then((value) => value),
            lookup.finally(() => {}),
        ]);
        await jest.advanceTimersByTimeAsync(250);
        const value = [true, name, "id"];
        await expect(seen).resolves.toEqual([value, value, value]);
        expect(calls).toBe(2);
        expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it("waits for the first observer of a lazy read and reuses its result", async () => {
        let evaluations = 0;
        const query = {
            [Symbol.toStringTag]: "PrismaPromise",
            then(resolve: (v: number) => void) {
                resolve(++evaluations);
            },
        };
        const client = wrap({ track: { findFirst: () => query } }, name);
        const lookup = client.track.findFirst();
        await Promise.resolve();
        expect(evaluations).toBe(0);
        const outcomes = await Promise.all([lookup, lookup]);
        expect(outcomes).toEqual([1, 1]);
        expect(evaluations).toBe(1);
    });

    it("binds root methods and lets a transaction own its failure", async () => {
        const problem = new Error("Connection reset");
        let attempts = 0;
        const base = {
            async $transaction() {
                expect(this).toBe(base);
                attempts++;
                throw problem;
            },
        };
        const client = wrap(base, name);
        const rejected = expect(client.$transaction()).rejects.toBe(problem);
        await jest.advanceTimersByTimeAsync(800);
        await rejected;
        expect(attempts).toBe(1);
        expect(mockConnect).not.toHaveBeenCalled();
    });
});
