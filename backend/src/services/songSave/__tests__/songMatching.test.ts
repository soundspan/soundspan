import { artistNames } from "../../../utils/artistNormalization";
import {
    isSameRecording,
    type LibrarySong,
    matchLibrarySongs,
    type SongIdentity,
    titleNames,
} from "../songMatching";

const song: SongIdentity = {
    title: "Fake Empire",
    artist: "The National",
    album: "Boxer",
    duration: 205,
};

function libraryTrack(fields: Partial<LibrarySong> = {}): LibrarySong {
    return {
        id: "track-1",
        title: "Fake Empire",
        artistName: "The National",
        albumTitle: "Boxer",
        duration: 205,
        filePath: "The National/Boxer/01.flac",
        ...fields,
    };
}

const matchIds = (
    played: Partial<SongIdentity>,
    ...library: Array<Partial<LibrarySong>>
) =>
    [
        ...matchLibrarySongs(
            { ...song, ...played },
            library.map((fields) => libraryTrack(fields)),
        ),
    ].sort();

describe("artist names", () => {
    it.each([
        ["Zedd, Alessia Cara", "Alessia Cara"],
        ["Simon & Garfunkel", "Simon"],
        ["Anyma x Rebuke", "Rebuke"],
        ["Artist feat. Guest", "Guest"],
        ["Artist ft. Guest", "Guest"],
        ["Florence and the Machine", "Florence"],
    ])("looks for %s and for %s", (artist, part) => {
        expect(artistNames(artist)).toEqual(
            expect.arrayContaining([artist, part]),
        );
    });

    it("names a single artist once", () => {
        expect(artistNames("The National")).toEqual(["The National"]);
    });

    it("bounds the names that a query receives", () => {
        const crowd = Array.from({ length: 50 }, (_, i) => `A${i}`).join(", ");
        expect(artistNames(crowd)).toHaveLength(10);
        expect(artistNames("a".repeat(5_000))).toEqual(["a".repeat(300)]);
    });
});

describe("title names", () => {
    it.each([
        "Fake Empire (feat. Somebody)",
        "Fake Empire [ft. Somebody]",
        "Fake Empire (Featuring Somebody)",
        "Fake Empire feat. Somebody",
        "Fake Empire - 2017 Remaster",
    ])("also looks for %s without its addition", (title) => {
        expect(titleNames(title)).toEqual(
            expect.arrayContaining([title, "Fake Empire"]),
        );
    });

    it.each(["Defeat the Purpose", "Feather", "Left Behind"])(
        "finds no guest credit inside %s",
        (title) => {
            expect(titleNames(title)).toEqual([title]);
        },
    );
});

describe("songs in the library", () => {
    it.each<[string, Partial<SongIdentity>]>([
        ["equal names", {}],
        ["guest credits", { title: "Fake Empire (feat. Somebody)" }],
        ["joined artists", { artist: "The National, Somebody Else" }],
        ["another remaster", { title: "Fake Empire - 2017 Remaster" }],
        ["other case and accents", { title: "FAKÉ EMPIRE" }],
        ["another album", { album: "Best Of" }],
        ["an unknown album and length", { album: null, duration: null }],
    ])("matches despite %s", (_case, played) => {
        expect(matchIds(played, {})).toEqual(["track-1"]);
    });

    it("matches when only the library has guest credits", () => {
        expect(matchIds({}, { title: "Fake Empire (feat. Guest)" })).toEqual([
            "track-1",
        ]);
    });

    it.each<[string, Partial<LibrarySong>]>([
        ["title", { title: "Slow Show" }],
        ["artist", { artistName: "Somebody Else" }],
    ])("does not match another %s", (_field, track) => {
        expect(matchIds({}, track)).toEqual([]);
    });

    it("matches nothing in an empty library", () => {
        expect(matchIds({})).toEqual([]);
    });

    it("tells several copies apart from one", () => {
        const ids = matchIds(
            {},
            {},
            { id: "track-2", albumTitle: "Best Of" },
            { id: "other", title: "Slow Show" },
        );
        expect(ids).toEqual(["track-1", "track-2"]);
    });

    it("tells several copies apart from one when their names are misspelled", () => {
        const ids = matchIds(
            {},
            { title: "Fake Empires" },
            { id: "track-2", artistName: "The Nationals" },
        );
        expect(ids).toEqual(["track-1", "track-2"]);
    });

    it("tells non-Latin titles of one artist apart", () => {
        const played = { artist: "東京事変", title: "群青日和" };
        const track = { artistName: "東京事変", title: "群青日和" };
        expect(matchIds(played, track)).toEqual(["track-1"]);
        expect(matchIds(played, { ...track, title: "入水願い" })).toEqual([]);
        expect(matchIds(played, { ...track, artistName: "椎名林檎" })).toEqual(
            [],
        );
    });

    it("never matches names that have no letters", () => {
        expect(
            matchIds(
                { artist: "!!!", title: "???" },
                { artistName: "!!!", title: "..." },
            ),
        ).toEqual([]);
    });

    it.each([
        ["the same length", 205, 205, ["track-1"]],
        ["a length within three seconds", 205, 208, ["track-1"]],
        ["another length", 205, 209, []],
        ["an unknown played length", null, 205, []],
        ["an unknown library length", 205, 0, []],
    ])(
        "matches a compilation song with %s",
        (_case, played, duration, expected) => {
            expect(
                matchIds(
                    { duration: played },
                    { artistName: "Various Artists", duration },
                ),
            ).toEqual(expected);
        },
    );
});

describe("the same recording", () => {
    it.each<[string, Partial<SongIdentity>, Partial<LibrarySong>]>([
        ["equal names", {}, {}],
        ["other case, accents and punctuation", { title: "Faké  empire!" }, {}],
        ["a length within three seconds", {}, { duration: 202 }],
    ])("accepts %s", (_case, played, track) => {
        expect(
            isSameRecording({ ...song, ...played }, libraryTrack(track)),
        ).toBe(true);
    });

    it.each<[string, Partial<SongIdentity>, Partial<LibrarySong>]>([
        ["a live version", {}, { title: "Fake Empire (Live)" }],
        ["a remaster", {}, { title: "Fake Empire (2017 Remaster)" }],
        ["one of several artists", { artist: "The National, Guest" }, {}],
        ["another album", {}, { albumTitle: "Best Of" }],
        ["an unknown album", { album: null }, {}],
        ["another length", {}, { duration: 209 }],
        ["an unknown length", { duration: null }, {}],
    ])("refuses %s", (_case, played, track) => {
        expect(
            isSameRecording({ ...song, ...played }, libraryTrack(track)),
        ).toBe(false);
    });
});
