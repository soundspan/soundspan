import {
    resolveSavedArtists,
    tasteHintWeight,
    type PlayableArtist,
    type SavedArtistRow,
} from "../tastePolicy";

function artist(id: string, name = id, mbid = `mbid-${id}`): PlayableArtist {
    return {
        id,
        mbid,
        name,
        displayName: null,
        normalizedName: name.toLowerCase(),
    };
}

function saved(fields: Partial<SavedArtistRow>): SavedArtistRow {
    return {
        id: "row",
        artistId: null,
        artistMbid: null,
        artistName: "Gone",
        ...fields,
    };
}

const resolvedIds = (rows: SavedArtistRow[], playable: PlayableArtist[]) =>
    resolveSavedArtists(rows, playable).map((entry) => entry.artist?.id);

describe("taste hint weight", () => {
    it.each([
        [0, 1],
        [25, 0.5],
        [50, 0],
        [500, 0],
    ])("gives %i distinct plays a weight of %d", (played, weight) => {
        expect(tasteHintWeight(played)).toBe(weight);
    });
});

describe("saved artist resolution", () => {
    it("keeps a linked artist and reports one without playable tracks as unavailable", () => {
        const rows = [
            saved({ id: "1", artistId: "a" }),
            saved({ id: "2", artistId: "hidden", artistName: "A" }),
        ];
        expect(resolvedIds(rows, [artist("a", "A")])).toEqual(["a", undefined]);
    });

    it("prefers the MBID over a different artist with the saved name", () => {
        const row = saved({ artistMbid: "mbid-moved", artistName: "Air" });
        const playable = [artist("other", "Air"), artist("moved", "Air (FR)")];
        expect(resolvedIds([row], playable)).toEqual(["moved"]);
    });

    it("matches one normalized name and refuses an ambiguous one", () => {
        const row = saved({ artistName: "  BJÖRK " });
        const match = { ...artist("b"), normalizedName: "bjork" };
        expect(resolvedIds([row], [match])).toEqual(["b"]);
        expect(resolvedIds([row], [match, { ...match, id: "c" }])).toEqual([
            undefined,
        ]);
    });

    it("counts an artist loaded twice as one match", () => {
        const match = artist("a", "gone");
        expect(resolvedIds([saved({})], [match, match])).toEqual(["a"]);
    });

    it("never matches artists that have no normalized name", () => {
        const row = saved({ artistName: "   " });
        const blank = { ...artist("blank"), normalizedName: "" };
        expect(resolvedIds([row], [blank])).toEqual([undefined]);
    });

    it("drops a removed row that resolves to an artist saved again", () => {
        const rows = [
            saved({ id: "old", artistName: "a" }),
            saved({ id: "new", artistId: "a" }),
        ];
        const resolved = resolveSavedArtists(rows, [artist("a")]);
        expect(resolved.map((entry) => entry.row.id)).toEqual(["new"]);
    });
});
