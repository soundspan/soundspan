import type { RadioSelectionClient } from "../libraryRadioGenreCandidates";
import { sampleTracks } from "../libraryRadioRandomSample";

/** The position in the random key where the sample of a seed key starts. */
async function startOf(seedKey: string): Promise<number> {
    const findMany = jest.fn().mockResolvedValue([{ id: "track" }]);
    const client = { track: { findMany } } as unknown as RadioSelectionClient;
    await sampleTracks(client, { take: 1, seedKey });
    return findMany.mock.calls[0][0].where.random.gte;
}

const DAYS = Array.from({ length: 365 }, (_, day) =>
    new Date(Date.UTC(2027, 0, 1 + day)).toISOString().slice(0, 10),
);

describe("seeded track samples", () => {
    it("start at the same position for the same key", async () => {
        const key = "rediscover-2027-01-01-listener";
        expect(await startOf(key)).toBe(await startOf(key));
    });

    // A plain linear generator alternates between a few positions for some of
    // these keys, and then most of the library never comes up.
    it.each([
        ["a shared mix", (day: string) => `high-energy-${day}`],
        ["a mix of one listener", (day: string) => `rediscover-${day}-cmabc12`],
        ["a longer key", (day: string) => `rediscover-${day}-cmabc123`],
    ])("reach the whole library over a year for %s", async (_name, keyOf) => {
        const starts = await Promise.all(
            DAYS.map((day) => startOf(keyOf(day))),
        );
        const daysPerTenth = Array<number>(10).fill(0);
        for (const start of starts) daysPerTenth[Math.floor(start * 10)] += 1;
        const nearDays = starts.filter(
            (start, day) => day > 0 && Math.abs(start - starts[day - 1]) < 0.01,
        );

        expect(Math.min(...daysPerTenth)).toBeGreaterThan(15);
        expect(nearDays.length).toBeLessThan(25);
    });
});
