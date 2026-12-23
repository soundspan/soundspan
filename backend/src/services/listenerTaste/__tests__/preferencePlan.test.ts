import { planArtistRows, planGenreRows } from "../preferencePlan";
import type { PlayableArtist, SavedArtistRow } from "../tastePolicy";

const playable: PlayableArtist[] = ["a", "b"].map((id) => ({
    id,
    mbid: `mbid-${id}`,
    name: `Artist ${id}`,
    displayName: null,
    normalizedName: `artist ${id}`,
}));
const gone: SavedArtistRow = {
    id: "gone-row",
    artistId: null,
    artistMbid: "mbid-gone",
    artistName: "Gone",
};
const hidden: SavedArtistRow = { ...gone, id: "hidden-row", artistId: "h" };

describe("artist row planning", () => {
    it("keeps the request order, saved ids and unavailable artists", () => {
        const linked = { ...gone, id: "b-row", artistId: "b" };
        const { rows, rejected } = planArtistRows(
            [
                { preferenceId: "gone-row" },
                { artistId: "b" },
                { artistId: "a" },
                { artistId: "b" },
            ],
            [linked, gone],
            playable,
        );
        expect(rows.map(({ id, artistId }) => [id, artistId])).toEqual([
            ["gone-row", null],
            ["b-row", "b"],
            [undefined, "a"],
        ]);
        expect(rows[1]).toMatchObject({
            artistName: "Artist b",
            artistMbid: "mbid-b",
        });
        expect(rejected).toEqual({ artistIds: [], preferenceIds: [] });
    });

    it("keeps a saved artist that has no visible tracks", () => {
        const { rows } = planArtistRows([{ artistId: "h" }], [hidden], []);
        expect(rows).toEqual([hidden]);
    });

    it("rejects choices found neither in the library nor among saved rows", () => {
        const { rows, rejected } = planArtistRows(
            [{ artistId: "x" }, { preferenceId: "stranger" }],
            [gone],
            playable,
        );
        expect(rows).toEqual([]);
        expect(rejected).toEqual({
            artistIds: ["x"],
            preferenceIds: ["stranger"],
        });
    });
});

describe("genre row planning", () => {
    const catalog = [
        { genre: "trip hop", label: "Trip Hop", local: true, weight: 4 },
    ];

    it("folds case, removes duplicates and keeps the catalog label", () => {
        expect(planGenreRows([" TRIP HOP ", "trip hop"], [], catalog)).toEqual({
            rows: [{ genre: "trip hop", label: "Trip Hop" }],
            rejected: [],
        });
    });

    it("keeps a saved genre that left the library and rejects an unknown one", () => {
        const saved = [{ genre: "polka", label: "Polka" }];
        expect(planGenreRows(["polka", "nope"], saved, catalog)).toEqual({
            rows: saved,
            rejected: ["nope"],
        });
    });
});
