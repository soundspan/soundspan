import { z } from "zod";
import { BrowseResultCache, BrowseCacheBusy } from "../browseResultCache";

const log = jest.fn();
jest.mock("../../utils/logger", () => ({
    logger: { child: () => ({ debug: (...args: unknown[]) => log(...args) }) },
}));

const schema = z.object({ title: z.string() });
const initial = { title: "initial" };
const next = { title: "next" };
const key = ["scope", "quality", "route"] as const;
type Row = z.infer<typeof schema>;

function delayed() {
    let complete!: (value: Row) => void;
    const promise = new Promise<Row>((resolve) => {
        complete = resolve;
    });
    return { promise, complete };
}

afterEach(() => {
    jest.restoreAllMocks();
    log.mockClear();
});

it("joins concurrent fills, rejects excess work and releases capacity after failures", async () => {
    const cache = new BrowseResultCache<Row>(1);
    const pending = delayed();
    const load = jest.fn(() => pending.promise);
    const first = cache.read(key, schema, load);
    const second = cache.read(key, schema, load);
    await expect(cache.read(["other"], schema, load)).rejects.toBeInstanceOf(
        BrowseCacheBusy,
    );
    expect(load).toHaveBeenCalledTimes(1);
    pending.complete(initial);
    await expect(Promise.all([first, second])).resolves.toEqual([
        initial,
        initial,
    ]);
    const fail = async () => {
        throw new Error("fixture");
    };
    await expect(cache.read(["other"], schema, fail)).rejects.toThrow(
        "fixture",
    );
    await expect(
        cache.read(["other"], schema, async () => next),
    ).resolves.toEqual(next);
});

it("partitions ambiguous inputs and never logs identifiers or private data", async () => {
    const cache = new BrowseResultCache<Row>(2);
    const load = jest.fn(async () => ({
        title: "private-marker",
        extra: "not-for-viewers",
    }));
    await cache.read(["private-user", "a:b", "c"], schema, load);
    const result = await cache.read(["private-user", "a", "b:c"], schema, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ title: "private-marker" });
    expect(log).toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-");
});

it("returns snapshots, checks cached shapes and repairs incompatible entries", async () => {
    const cache = new BrowseResultCache<Row>(1);
    const load = jest.fn(async () => initial);
    const hit = await cache.read(key, schema, load);
    hit.title = "modified";
    expect(await cache.read(key, schema, load)).toEqual({ title: "initial" });
    expect(load).toHaveBeenCalledTimes(1);
    const changed = z.object({ title: z.literal("next") });
    await expect(cache.read(key, changed, async () => next)).resolves.toEqual(
        next,
    );
    expect(await cache.read(key, schema, load)).toEqual(next);
});

it("expires a hit at five minutes even when it was read again", async () => {
    const now = jest.spyOn(Date, "now").mockReturnValue(100);
    const cache = new BrowseResultCache<Row>(1);
    const load = jest.fn(async () => initial);
    await cache.read(key, schema, load);
    now.mockReturnValue(300_099);
    await cache.read(key, schema, load);
    expect(load).toHaveBeenCalledTimes(1);
    now.mockReturnValue(300_100);
    await cache.read(key, schema, load);
    expect(load).toHaveBeenCalledTimes(2);
});

it("sends large results uncached and evicts the oldest of 257 entries", async () => {
    const cache = new BrowseResultCache<Row>(1);
    const large = { title: "é".repeat(132_000) };
    const readLarge = jest.fn(async () => large);
    for (let i = 0; i < 2; i++)
        expect(await cache.read(key, schema, readLarge)).toEqual(large);
    expect(readLarge).toHaveBeenCalledTimes(2);
    const readSmall = jest.fn(async () => initial);
    for (let i = 0; i < 257; i++) await cache.read([i], schema, readSmall);
    await cache.read([256], schema, readSmall);
    expect(readSmall).toHaveBeenCalledTimes(257);
    await cache.read([0], schema, readSmall);
    expect(readSmall).toHaveBeenCalledTimes(258);
});

it("keeps a late fill from replacing a new generation after clearing", async () => {
    const cache = new BrowseResultCache<Row>(2);
    const pending = delayed();
    const first = cache.read(key, schema, () => pending.promise);
    cache.clear();
    await expect(cache.read(key, schema, async () => next)).resolves.toEqual(
        next,
    );
    pending.complete(initial);
    await first;
    await expect(cache.read(key, schema, async () => initial)).resolves.toEqual(
        next,
    );
});
