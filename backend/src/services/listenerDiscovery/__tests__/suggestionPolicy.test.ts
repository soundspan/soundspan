import {
    drawShelf,
    lastShownDays,
    parseSimilarArtists,
    REST_DAYS,
    restShare,
    scoreCandidates,
    selectEligible,
    suggestionDay,
    type SuggestionCandidate,
} from "../suggestionPolicy";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY = new Date("2026-05-10T00:00:00Z");
const daysBefore = (days: number) => new Date(DAY.getTime() - days * DAY_MS);
const MBID = "0383dadf-2a4e-4d10-a46a-e9e041da8eb3";

const seed = (name: string, weight = 1) => ({
    key: name.toLowerCase(),
    name,
    artistId: name,
    weight,
    origin: "played" as const,
});
const similar = (name: string, match: number, mbid: string | null = null) => ({
    name,
    mbid,
    match,
});
const known = (...names: string[]) => ({ knownKeys: new Set(names) });

describe("suggestionDay", () => {
    it("starts at midnight UTC", () => {
        const late = new Date("2026-05-10T23:59:59.999Z");
        expect(suggestionDay(late)).toEqual(DAY);
    });
});

describe("parseSimilarArtists", () => {
    it("keeps usable entries and drops malformed ones", () => {
        expect(
            parseSimilarArtists([
                { name: " Air ", mbid: MBID, match: 0.9 },
                { name: "Temp", mbid: "temp-1", match: 0.5 },
                { name: "", match: 1 },
                { name: "No match" },
                { name: "Zero", match: 0 },
                null,
                "text",
            ]),
        ).toEqual([similar("Air", 0.9, MBID), similar("Temp", 0.5)]);
    });

    it.each([null, undefined, {}, "[]"])("reads %p as empty", (value) =>
        expect(parseSimilarArtists(value)).toEqual([]),
    );
});

describe("scoreCandidates", () => {
    it("ranks an artist near two seeds first and names the closer seed", () => {
        const [first, second] = scoreCandidates(
            [
                {
                    seed: seed("Air"),
                    similar: [similar("Solo", 0.6), similar("Shared", 0.4)],
                },
                { seed: seed("Moby"), similar: [similar("SHARED", 0.5, MBID)] },
            ],
            known("air", "moby"),
        );
        expect(first).toEqual({
            key: "shared",
            name: "Shared",
            mbid: MBID,
            score: expect.closeTo(0.9),
            reason: "played",
            reasonArtist: "Moby",
        });
        expect(second.key).toBe("solo");
    });

    it("leaves out artists that the listener already knows", () => {
        const neighbors = [
            {
                seed: seed("Air"),
                similar: [similar("Disliked", 1), similar("New", 0.1)],
            },
        ];
        const found = scoreCandidates(neighbors, known("air", "disliked"));
        expect(found.map(({ key }) => key)).toEqual(["new"]);
    });

    it("damps a dominant seed", () => {
        const [first] = scoreCandidates(
            [
                { seed: seed("Top", 100), similar: [similar("Far", 0.05)] },
                { seed: seed("Other", 1), similar: [similar("Near", 0.9)] },
            ],
            known(),
        );
        expect(first.key).toBe("near");
    });
});

const candidate = (name: string, mbid: string | null = null) => ({
    key: name.toLowerCase(),
    name,
    mbid,
    score: 1,
    reason: "played" as const,
    reasonArtist: "Air",
});

describe("selectEligible", () => {
    const ranked = [
        candidate("Prince", MBID),
        candidate("The Artist", MBID),
        candidate("No Id"),
    ];
    const eligible = (...excluded: string[]) =>
        selectEligible(ranked, ({ key }) => excluded.includes(key)).map(
            ({ key }) => key,
        );

    it("keeps the best spelling of one artist", () => {
        expect(eligible()).toEqual(["prince", "no id"]);
    });

    it("excludes every spelling when one is excluded", () => {
        expect(eligible("the artist")).toEqual(["no id"]);
    });
});

describe("lastShownDays", () => {
    const row = (artistKey: string, days: number | null) => ({
        artistKey,
        artistMbid: MBID,
        shownOn: days === null ? null : daysBefore(days),
        hiddenAt: null,
    });

    it("takes the newest day of all spellings", () => {
        const days = lastShownDays(
            [candidate("Prince", MBID), candidate("Other")],
            [row("prince", 9), row("the artist", 2), row("symbol", null)],
        );
        expect([...days]).toEqual([["prince", daysBefore(2)]]);
    });
});

describe("restShare", () => {
    it("rises from nearly nothing to the full score", () => {
        const shares = [0, 1, 7, REST_DAYS - 1].map((days) =>
            restShare(daysBefore(days), DAY),
        );
        expect(shares[0]).toBeLessThan(0.1);
        expect([...shares].sort((a, b) => a - b)).toEqual(shares);
        expect(restShare(daysBefore(REST_DAYS), DAY)).toBe(1);
        expect(restShare(undefined, DAY)).toBe(1);
    });
});

describe("drawShelf", () => {
    const candidates: SuggestionCandidate[] = Array.from(
        { length: 100 },
        (_, index) => ({
            key: `artist-${index}`,
            name: `Artist ${index}`,
            mbid: null,
            score: 1 - index / 200,
            reason: "played",
            reasonArtist: "Air",
        }),
    );
    const draw = (
        day: Date,
        shownOn = new Map<string, Date>(),
        userId = "alice",
    ) =>
        drawShelf({ candidates, shownOn, userId, day, size: 20 }).map(
            ({ key }) => key,
        );

    it("gives the same shelf for the same listener and day", () => {
        expect(draw(DAY)).toEqual(draw(DAY));
        expect(draw(DAY)).not.toEqual(draw(DAY, undefined, "bob"));
    });

    it("rarely repeats artists of the last three days", () => {
        const shownOn = new Map<string, Date>();
        const repeats: number[] = [];
        for (let day = 0; day < 4; day += 1) {
            const date = new Date(DAY.getTime() + day * DAY_MS);
            const shelf = draw(date, shownOn);
            expect(new Set(shelf).size).toBe(20);
            repeats.push(shelf.filter((key) => shownOn.has(key)).length);
            for (const key of shelf) shownOn.set(key, date);
        }
        expect(Math.max(...repeats)).toBeLessThanOrEqual(8);
    });

    it("prefers better matches over many days", () => {
        const counts = new Map<string, number>();
        for (let day = 0; day < 200; day += 1) {
            for (const key of draw(new Date(DAY.getTime() + day * DAY_MS))) {
                counts.set(key, (counts.get(key) ?? 0) + 1);
            }
        }
        const total = (from: number) =>
            candidates
                .slice(from, from + 20)
                .reduce((sum, { key }) => sum + (counts.get(key) ?? 0), 0);
        expect(total(0)).toBeGreaterThan(total(80));
    });

    it("returns every candidate when there are too few", () => {
        const two = candidates.slice(0, 2);
        const shelf = drawShelf({
            candidates: two,
            shownOn: new Map([[two[0].key, DAY]]),
            userId: "alice",
            day: DAY,
            size: 20,
        });
        expect(shelf).toHaveLength(2);
    });
});
