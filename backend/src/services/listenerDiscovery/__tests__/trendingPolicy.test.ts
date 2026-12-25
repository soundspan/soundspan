import type { TasteSeed } from "../../listenerTaste/tasteProfilePolicy";
import { orderChart, parseChart, scoreArtists } from "../trendingPolicy";

const AIR_MBID = "F59C5520-5F46-4D2C-B2C4-822EABF53419";
const row = (artist: string, name: string, extra: object = {}) => ({
    name,
    duration: "0",
    artist: { name: artist, mbid: "" },
    ...extra,
});
const seed = (name: string, weight: number): TasteSeed => ({
    key: name.toLowerCase(),
    name,
    artistId: null,
    weight,
    origin: "played",
});
const CHART = parseChart(
    ["A", "A", "A", "B", "C", "D", "E"].map((artist, index) =>
        row(artist, `Song ${index + 1}`),
    ),
);
const NOBODY = {
    avoidedKeys: new Set<string>(),
    avoidedMbids: new Set<string>(),
};
const order = (overrides: Partial<Parameters<typeof orderChart>[0]> = {}) =>
    orderChart({
        songs: CHART,
        scores: new Map(),
        excluded: NOBODY,
        userId: "listener",
        day: new Date("2026-05-10T00:00:00Z"),
        ...overrides,
    }).map(({ title }) => title);

describe("parseChart", () => {
    it("reads positions, lengths and real MusicBrainz ids", () => {
        const songs = parseChart([
            row("Air", "La femme d'argent", {
                duration: "429",
                artist: { name: "Air", mbid: AIR_MBID },
            }),
            row("Moby", "Porcelain"),
        ]);
        expect(songs).toEqual([
            {
                songKey: "air|lafemmedargent",
                rank: 1,
                title: "La femme d'argent",
                artistName: "Air",
                artistMbid: AIR_MBID.toLowerCase(),
                durationSec: 429,
            },
            expect.objectContaining({
                rank: 2,
                artistMbid: null,
                durationSec: null,
            }),
        ]);
    });

    it("keeps the best position of a repeated song and skips broken rows", () => {
        const songs = parseChart([
            row("Air", "Sexy Boy"),
            row("AIR", "Sexy Boy (Remastered)"),
            row("Unknown Artist", "Noise"),
            { name: "No artist" },
            row("Moby", "Porcelain"),
        ]);
        expect(songs.map(({ rank, title }) => [rank, title])).toEqual([
            [1, "Sexy Boy"],
            [2, "Porcelain"],
        ]);
    });

    it("reads (with A) as a guest credit", () => {
        const songs = parseChart([
            row("Kendrick Lamar", "luther (with SZA)"),
            row("Kendrick Lamar", "luther"),
            row("U2", "With or Without You"),
        ]);
        expect(songs.map(({ title }) => title)).toEqual([
            "luther (with SZA)",
            "With or Without You",
        ]);
    });

    it("refuses a chart without any usable row", () => {
        expect(() => parseChart([{ name: "" }])).toThrow();
    });
});

describe("scoreArtists", () => {
    it("ranks a played artist above one that is only similar to it", () => {
        const air = seed("Air", 9);
        const scores = scoreArtists(
            [air],
            [
                {
                    seed: air,
                    similar: [{ name: "Moby", mbid: null, match: 1 }],
                },
            ],
        );
        expect(scores.get("air")).toBe(3);
        expect(scores.get("moby")).toBe(1.5);
        expect(scores.has("abba")).toBe(false);
    });
});

describe("orderChart", () => {
    it("keeps chart order without a match, with two songs per artist", () => {
        expect(order()).toEqual([
            "Song 1",
            "Song 2",
            "Song 4",
            "Song 5",
            "Song 6",
            "Song 7",
        ]);
    });

    it("puts matching artists first and the rest in chart order", () => {
        const scores = new Map([
            ["d", 1],
            ["e", 1],
        ]);
        const titles = order({ scores });
        expect(new Set(titles.slice(0, 2))).toEqual(
            new Set(["Song 6", "Song 7"]),
        );
        expect(titles.slice(2)).toEqual([
            "Song 1",
            "Song 2",
            "Song 4",
            "Song 5",
        ]);
    });

    it("changes the matching songs by day and repeats within one", () => {
        const scores = new Map(
            ["a", "b", "c", "d", "e"].map((key) => [key, 1]),
        );
        const days = Array.from({ length: 8 }, (_, index) =>
            order({
                scores,
                day: new Date(Date.UTC(2026, 4, index + 1)),
            }).join(),
        );
        expect(new Set(days).size).toBeGreaterThan(1);
        expect(order({ scores })).toEqual(order({ scores }));
    });

    it("leads with the favorite artist on most days", () => {
        const scores = new Map([
            ["d", 10],
            ["e", 1],
        ]);
        const leads = Array.from(
            { length: 60 },
            (_, index) =>
                order({
                    scores,
                    day: new Date(Date.UTC(2026, 0, index + 1)),
                })[0],
        ).filter((title) => title === "Song 6");
        expect(leads.length).toBeGreaterThan(40);
    });

    it("counts an artist under every spelling of its name", () => {
        const songs = CHART.slice(3).map((song) => ({
            ...song,
            artistMbid: "one-artist",
        }));
        expect(order({ songs })).toEqual(["Song 4", "Song 5"]);
    });

    it("leaves out excluded artists by name and by MusicBrainz id", () => {
        const mbid = AIR_MBID.toLowerCase();
        const songs = CHART.map((song) =>
            song.artistName === "C" ? { ...song, artistMbid: mbid } : song,
        );
        const titles = order({
            songs,
            excluded: {
                avoidedKeys: new Set(["b"]),
                avoidedMbids: new Set([mbid]),
            },
        });
        expect(titles).toEqual(["Song 1", "Song 2", "Song 6", "Song 7"]);
    });
});
