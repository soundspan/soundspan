import {
    drawReleases,
    hasAvoidedArtist,
    releaseLookupWindow,
    startsRun,
    toReleaseEntry,
    type ReleaseDraw,
    type ReleaseEntry,
} from "../releasePolicy";

const DAY = new Date("2026-05-10T00:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const before = (days: number) => new Date(DAY.getTime() - days * DAY_MS);
const ID = "20244d07-534f-4eff-b4d4-930878889970";
const ARTIST = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
const GUEST = "cc197bad-dc9c-440d-a5b5-d52ba2e14234";
const window = releaseLookupWindow(DAY);

const group = (over: object = {}) => ({
    id: ID.toUpperCase(),
    title: " Moon Safari ",
    "primary-type": "Album",
    "first-release-date": "2026-05-01",
    "artist-credit": [
        {
            name: "AIR",
            joinphrase: " feat. ",
            artist: { id: ARTIST, name: "Air" },
        },
        { name: "Beth", artist: { id: GUEST, name: "Beth Hirsch" } },
    ],
    ...over,
});

describe("toReleaseEntry", () => {
    it("reads the title, credit and day", () => {
        expect(toReleaseEntry(group(), window)).toEqual({
            rgMbid: ID,
            title: "Moon Safari",
            artistName: "Air",
            artistCredit: "AIR feat. Beth",
            artistMbids: [ARTIST, GUEST],
            primaryType: "Album",
            releaseDate: new Date("2026-05-01T00:00:00Z"),
        });
    });

    it.each([
        ["a month without a day", { "first-release-date": "2026-05" }],
        ["a day that does not exist", { "first-release-date": "2026-02-31" }],
        ["no date", { "first-release-date": undefined }],
        ["an old release", { "first-release-date": "2026-02-08" }],
        ["a far release", { "first-release-date": "2026-08-09" }],
        ["a broadcast", { "primary-type": "Broadcast" }],
        ["a live album", { "secondary-types": ["Live"] }],
        ["an invalid id", { id: "../admin" }],
        ["an empty title", { title: "  " }],
        ["no credit", { "artist-credit": [] }],
        ["a credit without an id", { "artist-credit": [{ name: "Air" }] }],
        ["a credit that is no object", { "artist-credit": [null] }],
        [
            "a guest without an id",
            {
                "artist-credit": [
                    { artist: { id: ARTIST, name: "Air" } },
                    { name: "Beth" },
                ],
            },
        ],
    ])("rejects %s", (_reason, over) => {
        expect(toReleaseEntry(group(over), window)).toBeNull();
    });

    it.each(["2026-02-09", "2026-08-08"])("accepts the edge %s", (date) => {
        const edge = group({ "first-release-date": date });
        expect(toReleaseEntry(edge, window)).not.toBeNull();
    });
});

const release = (
    rgMbid: string,
    artist = rgMbid,
    daysAgo = 10,
): ReleaseEntry => ({
    rgMbid,
    title: rgMbid,
    artistName: artist,
    artistCredit: artist,
    artistMbids: [artist],
    primaryType: "Album",
    releaseDate: before(daysAgo),
});

const draw = (over: Partial<ReleaseDraw>) =>
    drawReleases({
        releases: [],
        weights: new Map(
            (over.releases ?? []).flatMap(({ artistMbids }) =>
                artistMbids.map((id) => [id, 1] as const),
            ),
        ),
        shownOn: new Map(),
        userId: "alice",
        day: DAY,
        size: 1,
        ...over,
    });

/** Count how often each release wins the only place over many days. */
function countWins(over: Partial<ReleaseDraw>): Record<string, number> {
    const wins: Record<string, number> = {};
    for (let listener = 0; listener < 400; listener += 1) {
        const [winner] = draw({ ...over, userId: `listener-${listener}` });
        wins[winner.rgMbid] = (wins[winner.rgMbid] ?? 0) + 1;
    }
    return wins;
}

describe("drawReleases", () => {
    const pair = [release("a"), release("b")];

    it("draws favorite artists more often without shutting others out", () => {
        const weights = new Map([
            ["a", 16],
            ["b", 1],
        ]);
        const wins = countWins({ releases: pair, weights });
        expect(wins.a).toBeGreaterThan(290);
        expect(wins.b).toBeGreaterThan(40);
    });

    it("draws newer releases more often", () => {
        const wins = countWins({
            releases: [release("a", "a", 0), release("b", "b", 89)],
        });
        expect(wins.a).toBeGreaterThan(280);
        expect(wins.b).toBeGreaterThan(40);
    });

    it("rests a release after its first day", () => {
        const resting = new Map([["a", before(1)]]);
        const wins = countWins({ releases: pair, shownOn: resting });
        expect(wins.b).toBeGreaterThan(340);
        const today = new Map([["a", DAY]]);
        expect(countWins({ releases: pair, shownOn: today })).toEqual(
            countWins({ releases: pair }),
        );
    });

    it("keeps the order of the others when a release is added", () => {
        const many = Array.from({ length: 30 }, (_, n) => release(`r${n}`));
        const first = draw({ releases: many, size: 10 });
        const second = draw({ releases: [release("new"), ...many], size: 11 });
        expect(second).toEqual(expect.arrayContaining(first.slice(0, 9)));
    });

    it("limits one artist and lists the newest first", () => {
        const releases = [
            release("a", "same", 3),
            release("b", "same", 2),
            release("c", "same", 1),
            release("d", "other", 50),
        ];
        const shelf = draw({ releases, size: 10 });
        expect(shelf).toHaveLength(3);
        const days = shelf.map(({ releaseDate }) => releaseDate.getTime());
        expect(days).toEqual([...days].sort((left, right) => right - left));
        expect(shelf.at(-1)?.rgMbid).toBe("d");
    });

    it("limits an artist who shares every release, followed or not", () => {
        const releases = ["a", "b", "c"].map((id) => ({
            ...release(id),
            artistMbids: [id, "shared"],
        }));
        for (const ids of [["shared"], ["a", "b", "c"]]) {
            const weights = new Map(ids.map((id) => [id, 1]));
            expect(draw({ releases, weights, size: 10 })).toHaveLength(2);
        }
    });
});

describe("hasAvoidedArtist", () => {
    const avoided = {
        avoidedKeys: new Set(["loud"]),
        avoidedMbids: new Set([GUEST]),
    };

    it.each([
        ["Air", [ARTIST], false],
        ["LOUD", [ARTIST], true],
        ["Air", [ARTIST, GUEST], true],
    ])("%s with %j: %s", (artistName, artistMbids, expected) => {
        const release = { artistName, artistMbids };
        expect(hasAvoidedArtist(release, avoided)).toBe(expected);
    });
});

describe("startsRun", () => {
    it.each([
        [undefined, true],
        [null, true],
        [DAY, false],
        [before(20), false],
        [before(21), true],
    ])("shown on %s: %s", (shownOn, expected) => {
        expect(startsRun(shownOn, DAY)).toBe(expected);
    });
});
