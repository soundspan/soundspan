jest.mock("../../../utils/db", () => ({ prisma: {} }));

import { identityValues } from "../recordingIdentity";
import {
    createRecordingResolver,
    toLinkedRows,
    type LinkBudget,
} from "../recordingLinks";
import { song } from "./stationFixtures";

/** A chain of rows in which each row shares one identity with the next. */
const chain = (length: number) =>
    Array.from({ length }, (_, index) => ({
        keys: [`hash:${index}`, `hash:${index + 1}`],
    }));
const WIDE: LinkBudget = { rounds: 50, identities: 1_000 };

function resolver(length: number, budget: LinkBudget) {
    const rows = chain(length);
    const load = jest.fn(async (keys: readonly string[]) =>
        rows.filter((row) => row.keys.some((key) => keys.includes(key))),
    );
    return { load, ...createRecordingResolver(budget, load) };
}
const linked = song("linked", { keys: ["track:linked", "hash:0"] });
const alone = song("alone");
const idsOf = (tracks: { id: string }[]) => tracks.map(({ id }) => id);

it("follows links until nothing new appears", async () => {
    const { resolve } = resolver(8, WIDE);
    const [resolved] = await resolve([linked]);
    expect(resolved.keys).toContain("hash:8");
});

it.each([
    ["rounds", { ...WIDE, rounds: 3 }],
    ["identities", { ...WIDE, identities: 5 }],
])("leaves out a recording that exceeds the %s", async (_name, budget) => {
    const { resolve } = resolver(8, budget);
    expect(idsOf(await resolve([alone, linked]))).toEqual(["alone"]);
    // Another copy of the same recording stays out on a later page.
    const copy = song("copy", { keys: ["track:copy", "hash:0"] });
    expect(idsOf(await resolve([alone, copy]))).toEqual(["alone"]);
});

it("looks up each identity once per request", async () => {
    const { load, resolve } = resolver(2, WIDE);
    await resolve([linked]);
    const calls = load.mock.calls.length;
    await resolve([linked]);
    expect(load).toHaveBeenCalledTimes(calls);
});

it("reads the identities that stored tracks and mappings join", () => {
    const rows = toLinkedRows(
        [
            {
                id: "copy",
                dedupOfTrackId: "winner",
                recordingMbid: "m",
                audioHash: "sha256:h",
                mappings: [{ trackTidalId: "t", trackYtMusicId: null }],
            },
        ],
        [{ trackId: null, trackTidalId: "t", trackYtMusicId: "y" }],
    );
    expect(rows).toEqual([
        {
            keys: [
                "track:copy",
                "track:winner",
                "mbid:m",
                "hash:sha256:h",
                "tidal:t",
            ],
        },
        { keys: ["tidal:t", "youtube:y"] },
    ]);
    const keys = rows.flatMap((row) => row.keys);
    expect(identityValues(keys, "track")).toEqual(["copy", "winner"]);
    expect(identityValues(keys, "tidal")).toEqual(["t"]);
    // A hash contains the separator itself.
    expect(identityValues(keys, "hash")).toEqual(["sha256:h"]);
});
