import { calculateSimilarity, matchAlbum } from "../fuzzyMatch";
import {
    buildM3UMatchIndex,
    matchM3UEntryAgainstLibrary,
    matchTrackAgainstLibrary,
    normalizeString,
    normalizeTrackTitle,
    stringSimilarity,
    type LocalTrackCandidate,
} from "../trackMatching";
import { normalizeArtistName } from "../artistNormalization";

type Song = readonly [artist: string, title: string];

function inLibrary([artistName, title]: Song): LocalTrackCandidate {
    return {
        id: "local",
        artistName,
        title,
        albumTitle: "Album",
        duration: 180,
        filePath: "/music/library-file.flac",
    };
}

function importMatch([artist, title]: Song, library: Song) {
    return matchTrackAgainstLibrary({ artist, title }, [inLibrary(library)]);
}

function m3uMatch([artist, title]: Song, library: Song) {
    return matchM3UEntryAgainstLibrary(
        { filePath: "other-file.mp3", artist, title, durationSeconds: 180 },
        buildM3UMatchIndex([inLibrary(library)]),
    );
}

const DIFFERENT_SONGS: [string, Song, Song][] = [
    ["Japanese", ["YOASOBI", "群青"], ["YOASOBI", "夜に駆ける"]],
    ["Japanese artists", ["東京事変", "群青日和"], ["椎名林檎", "丸の内"]],
    ["voiced kana", ["かき", "かき"], ["がき", "がき"]],
    ["separate voicing marks", ["は゛", "は゛"], ["は゜", "は゜"]],
    ["Cyrillic", ["Кино", "Группа крови"], ["Земфира", "Искала"]],
    ["Japanese and Cyrillic", ["東京事変", "群青"], ["Кино", "Кукушка"]],
    ["Korean", ["아이유", "밤편지"], ["방탄소년단", "봄날"]],
    ["Korean final consonants", ["가", "나"], ["각", "낙"]],
    ["Arabic", ["فيروز", "نسم علينا الهوا"], ["أم كلثوم", "انت عمري"]],
    ["Hebrew", ["עידן רייכל", "בואי"], ["אריק איינשטיין", "עוף גוזל"]],
    ["Hindi vowels", ["दिल", "दिन"], ["दाल", "दान"]],
    ["Thai vowels", ["กา", "มา"], ["กี", "มี"]],
    ["Greek", ["Βασίλης", "Σαββατόβραδο"], ["Χάρις", "Όλα"]],
    ["symbols", ["!!!", "???"], ["+/-", "..."]],
    ["emoji", ["❤️", "⭐️"], ["☀️", "☁️"]],
    ["a modifier and a letter", ["ABBA", "★ʰ"], ["ABBA", "h"]],
    ["a circled letter and a letter", ["ABBA", "ⓜ"], ["ABBA", "m"]],
    ["joined emoji", ["👩\u200d🎤", "👩\u200d🎤"], ["👩🎤", "👩🎤"]],
    ["symbols with an edition", ["ABBA", "★ (Live)"], ["ABBA", "☆ (Live)"]],
    ["mixed scripts", ["Aimer アイ", "残響散歌"], ["Aimer アイ", "カタオモイ"]],
    ["Latin", ["ABBA", "SOS"], ["Queen", "Jealousy"]],
    ["nothing at all", ["", ""], [" ", " "]],
    ["an unknown title", ["Кино", ""], ["Кино", ""]],
    ["an unknown artist", ["", "Кукушка"], ["", "Кукушка"]],
];

const SAME_SONGS: [string, Song, Song][] = [
    ["Japanese", ["東京事変", "群青日和"], ["東京事変", "群青日和"]],
    ["decomposed kana", ["がき", "ガラス"], ["か\u3099き", "カ\u3099ラス"]],
    ["separate voicing marks", ["は゛", "は゜"], ["ば", "ぱ"]],
    ["half-width kana", ["ｶﾞｷ", "ﾗｲﾌ"], ["ガキ", "ライフ"]],
    [
        "Cyrillic in capitals",
        ["КИНО", "ГРУППА КРОВИ"],
        ["Кино", "Группа крови"],
    ],
    ["Cyrillic yo", ["Ёлка", "Около тебя"], ["Елка", "Около тебя"]],
    [
        "decomposed Hangul",
        ["방탄소년단", "봄날"],
        ["방탄소년단".normalize("NFD"), "봄날".normalize("NFD")],
    ],
    ["Arabic", ["فيروز", "نسم علينا الهوا"], ["فيروز", "نسم علينا الهوا"]],
    ["Hindi", ["दिल", "दिन"], ["दिल", "दिन"]],
    ["Greek accents", ["Χάρις", "Όλα"], ["ΧΑΡΙΣ".normalize("NFC"), "ΟΛΑ"]],
    ["symbols", ["!!!", "÷"], ["!!!", "÷"]],
    ["emoji presentation", ["❤️", "⭐️"], ["❤", "⭐"]],
    ["mixed scripts", ["Aimer", "カタオモイ!"], ["aimer", "カタオモイ"]],
    [
        "a symbol and an edition",
        ["Ed Sheeran", "÷ (Deluxe Edition)"],
        ["Ed Sheeran", "÷"],
    ],
    ["a bracketed title", ["Кино", "[Untitled]"], ["Кино", "Untitled"]],
    ["a Latin digraph", ["ABBA", "ǅem"], ["ABBA", "Džem"]],
    ["Latin", ["Beyoncé", "Déjà Vu"], ["Beyonce", "Deja Vu"]],
];

describe("song matching in every script", () => {
    it.each(DIFFERENT_SONGS)("keeps %s apart", (_script, wanted, library) => {
        expect(importMatch(wanted, library)).toBeNull();
        expect(m3uMatch(wanted, library)).toBeNull();
    });

    it.each(SAME_SONGS)("matches %s", (_script, wanted, library) => {
        expect(importMatch(wanted, library)).toMatchObject({
            trackId: "local",
            matchType: "exact",
        });
        expect(m3uMatch(wanted, library)).toMatchObject({
            trackId: "local",
            matchType: "exact",
        });
    });
});

describe("M3U filenames", () => {
    it.each(["[01]", "---"])("finds %s by its tags", (stem) => {
        const named = (id: string, title: string, file: string) => ({
            ...inLibrary(["ABBA", title]),
            id,
            filePath: `y/${file}.flac`,
        });
        const index = buildM3UMatchIndex([
            named("other", "Waterloo", stem === "[01]" ? "01" : stem),
            named("same", "SOS", "SOS"),
        ]);

        expect(
            matchM3UEntryAgainstLibrary(
                {
                    filePath: `x/${stem}.mp3`,
                    artist: "ABBA",
                    title: "SOS",
                    durationSeconds: 180,
                },
                index,
            ),
        ).toMatchObject({ trackId: "same", matchType: "exact" });
    });
});

describe("albums of one song", () => {
    it("does not take a symbol-only album for a variant of another", () => {
        const song = { artist: "ABBA", title: "SOS" };
        const copies = ["Moon", "!!!!", "!!!"].map((albumTitle) => ({
            ...inLibrary([song.artist, song.title]),
            id: albumTitle,
            albumTitle,
        }));
        const match = (album: string, library: LocalTrackCandidate[]) =>
            matchTrackAgainstLibrary({ ...song, album }, library);

        expect(match("!!!", copies)).toMatchObject({
            trackId: "!!!",
            matchConfidence: 100,
        });
        expect(match("!!!", copies.slice(0, 2))).toMatchObject({
            trackId: "Moon",
            matchConfidence: 85,
        });
    });
});

describe("album matching in every script", () => {
    it.each(DIFFERENT_SONGS)("keeps %s apart", (_script, wanted, library) => {
        expect(matchAlbum(...wanted, ...library)).toBe(false);
    });

    it.each(SAME_SONGS)("matches %s", (_script, wanted, library) => {
        expect(matchAlbum(...wanted, ...library)).toBe(true);
    });

    it("scores empty and symbol-only names by their text", () => {
        expect(calculateSimilarity("", "")).toBe(0);
        expect(calculateSimilarity("群青", "Кино")).toBe(0);
        expect(calculateSimilarity("÷", "×")).toBe(0);
        expect(calculateSimilarity("!!!", "!!!")).toBe(1);
        expect(calculateSimilarity("!!!", "!!!!")).toBe(0);
    });
});

describe("name text", () => {
    it.each(["", "  ", "\u200b"])("gives blank name %j no score", (blank) => {
        expect(stringSimilarity(blank, blank)).toBe(0);
        expect(stringSimilarity(blank, "Кино")).toBe(0);
    });

    it("compares symbol-only names whole", () => {
        expect(stringSimilarity("!!!", "!!!")).toBe(100);
        expect(stringSimilarity("!!!", "!!!!")).toBe(0);
        expect(stringSimilarity("! ?", "! +")).toBe(0);
    });

    it.each(["방탄소년단", "がらす", "Кино", "Йорш", "दिल", "Mø", "!!!"])(
        "finds %s under the stored artist name",
        (name) => {
            expect(normalizeString(name)).toBe(normalizeArtistName(name));
        },
    );

    it.each(["½", "⑴", "4½ Minutes", "𝐀𝐁", "ⓜ", "がらす", "Ænima", "!!!"])(
        "keeps the normalized form of %s when it is normalized again",
        (title) => {
            const normalized = normalizeTrackTitle(title);
            expect(normalizeTrackTitle(normalized)).toBe(normalized);
            expect(stringSimilarity(normalized, title)).toBe(100);
        },
    );

    it("has one normalized form for every character in Unicode", () => {
        const unstable: string[] = [];
        for (let code = 0; code <= 0x10ffff; code++) {
            if (code >= 0xd800 && code <= 0xdfff) continue;
            const once = normalizeTrackTitle(String.fromCodePoint(code));
            if (normalizeTrackTitle(once) !== once)
                unstable.push(code.toString(16));
        }
        expect(unstable).toEqual([]);
    });

    it("does not read a fraction as another number", () => {
        expect(stringSimilarity(normalizeTrackTitle("½"), "12")).toBe(0);
    });

    it("measures a Korean title in syllables", () => {
        expect(normalizeTrackTitle("사랑해요")).toHaveLength(4);
    });
});

describe("Latin names", () => {
    it.each([
        ["AC/DC", "acdc"],
        ["Simon & Garfunkel", "simon garfunkel"],
        ["Ke$ha", "keha"],
        ["Hawai\u02bbi", "hawaii"],
        ["\u02bfAlī", "ali"],
        ["Song™ ♥", "song"],
        ["snake_case", "snake_case"],
        ["Sigur Rós", "sigur ros"],
    ])("normalizes %s as before", (name, expected) => {
        expect(normalizeString(name)).toBe(expected);
    });

    it.each([
        ["Ænima", "Aenima"],
        ["Łona", "Lona"],
        ["Røyksopp", "Royksopp"],
        ["Straße", "Strasse"],
    ])("treats %s and %s as one spelling", (first, second) => {
        expect(stringSimilarity(first, second)).toBe(100);
        expect(calculateSimilarity(first, second)).toBe(1);
    });

    it("ignores accents when it compares album names", () => {
        expect(calculateSimilarity("Motörhead", "Motorhead")).toBe(1);
    });
});
