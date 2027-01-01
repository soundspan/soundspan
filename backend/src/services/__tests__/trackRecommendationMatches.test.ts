import {
    matchTrackSuggestions,
    parseTrackSuggestions,
} from "../trackRecommendationMatches";

type Rows = Parameters<typeof matchTrackSuggestions>[1];

function matchedIds(
    artist: string,
    name: string,
    library: string[],
    libraryArtist = artist,
) {
    const rows = library.map((title) => ({
        id: title,
        title,
        fileSize: 1,
        album: { artist: { name: libraryArtist } },
    })) as unknown as Rows;
    return matchTrackSuggestions(
        parseTrackSuggestions([{ name, artist, match: 1 }]),
        rows,
    ).map((track) => ("id" in track ? track.id : null));
}

describe("matchTrackSuggestions", () => {
    it.each([
        ["Japanese", "東京事変", "群青日和", "入水願い"],
        ["Cyrillic", "Кино", "Группа крови", "Кукушка"],
        ["Hindi", "लता", "मिली", "माला"],
        ["Latin", "ABBA", "Waterloo", "SOS"],
        ["symbol-only", "ABBA", "!!!", "!!!!"],
    ])(
        "finds a %s song and not another one",
        (_script, artist, song, other) => {
            expect(matchedIds(artist, song, [other, song])).toEqual([song]);
            expect(matchedIds(artist, song, [other])).toEqual([null]);
        },
    );

    it.each([
        ["か", "が"],
        ["कि", "का"],
        ["가", "각"],
        ["❤️", "☀️"],
    ])("keeps the artists %s and %s apart", (artist, libraryArtist) => {
        expect(matchedIds(artist, "群青", ["群青"], libraryArtist)).toEqual([
            null,
        ]);
    });

    it("reads an underscore in a title as a space", () => {
        expect(matchedIds("ABBA", "Let It Be", ["Let_It_Be"])).toEqual([
            "Let_It_Be",
        ]);
    });

    it("ignores punctuation in an artist name", () => {
        expect(matchedIds("AC/DC", "T.N.T.", ["TNT"], "AC DC")).toEqual([
            "TNT",
        ]);
    });
});
