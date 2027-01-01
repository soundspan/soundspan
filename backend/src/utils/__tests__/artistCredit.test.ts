import { canBeSameArtist, type SongCredit } from "../artistCredit";

type Artist = SongCredit["artist"];
type Case = [name: string, first: Artist, second: Artist];

const SAME: Case[] = [
    ["a leading article", "The Paper Lanterns", "Paper Lanterns"],
    ["only an article", "The The", "The The"],
    ["an ampersand", "Salt & Ember", "Salt and Ember"],
    ["accents and case", "Zoë Ávila", "ZOE AVILA"],
    ["a slash", "AC/DC", "AC DC"],
    ["a letter written as a sign", "P!nk", "Pink"],
    ["a sign without its letter", "P!nk", "Pnk"],
    ["letters with dashes", "D-N-A", "DNA"],
    ["brackets inside a word", "L(and)ing", "Landing"],
    ["a guest", "Mira Holt feat. Dex Orlo", "Mira Holt"],
    ["a guest in brackets", "Mira Holt (feat. Dex Orlo)", "Dex Orlo"],
    ["other guests", "Mira Holt feat. Dex Orlo", "Mira Holt & Xavi Quell"],
    ["other guests in brackets", "Juno (feat. Mira)", "Juno (feat. Dex)"],
    ["a collaboration in capitals", "JUNO FEAT. MIRA", "Juno"],
    ["several artists", "Dex Orlo, Mira Holt & Juno", "Juno, Mira Holt"],
    ["a one-word artist of a credit", "Juno & Mira", "Mira"],
    ["a list of names", ["Mira Holt", "Dex Orlo"], "Dex Orlo"],
    ["a band of a leader", "Mira Holt & the Embers", "Mira Holt"],
    ["a one-word leader", "Juno & The Embers", "Juno"],
    ["a longer name", "The Mira Holt Experience", "Mira Holt"],
    ["a parent and a child", "Mira Holt", "Mira Holt, Jr."],
    // The scores decide about a tribute, as for any other longer name.
    ["a tribute act", "Mira Holt", "Mira Holt Tribute"],
    ["another script", "群青レコード", "群青レコード"],
    ["symbols only", "!!!", "!!!"],
    ["an unknown artist", "Unknown Artist", "Mira Holt"],
    ["a blank artist", "  ", "Mira Holt"],
    ["no artist", [], "Mira Holt"],
    ["a compilation", "VA", "Mira Holt"],
    ["a soundtrack", "Original Soundtrack", "Mira Holt"],
    ["a cast", "Original Broadway Cast", "Mira Holt"],
];

const UNCLEAR: Case[] = [
    ["one word of two bands", "Of Salt & Men", "Of Embers and Men"],
    ["one word of a longer name", "Holt", "Mira Holt"],
    ["a doubled word", "Juno Juno", "Juno Marek"],
    ["a shared guest", "Mira Holt & Juno", "Dex Orlo & Juno"],
    ["a shared guest in a list", "Dex feat. Mira", ["Juno", "Mira"]],
    ["another spelling", "Bryan Holter", "Brian Holter"],
    ["a romanized name", "Тихий Берег", "Tikhiy Bereg"],
];

const DIFFERENT: Case[] = [
    ["a shared word", "The Lantern Brothers", "The Harbor Brothers"],
    ["a shared first name", "Mira Holt", "Mira Quell"],
    ["a shared article", "The Lanterns", "The Harbors"],
    ["a shared kind of group", "The Lantern Band", "The Harbor Band"],
    ["a shared way to write guests", "Juno feat. Mira", "Dex feat. Xavi"],
    ["nothing shared", "Lanterns", "Mira Holt"],
    ["the same script", "群青レコード", "椎名堂"],
    ["other symbols", "!!!", "???"],
    ["symbols and letters", "!!!", "Lanterns"],
    ["a band that is called Cast", "Cast", "Mira Holt"],
];

function can(first: Artist, second: Artist, both: Partial<SongCredit> = {}) {
    return canBeSameArtist(
        { ...both, artist: first },
        { ...both, artist: second },
    );
}

describe("canBeSameArtist", () => {
    it.each(SAME)("accepts %s", (_case, first, second) => {
        expect(can(first, second)).toBe(true);
    });

    it.each(UNCLEAR)("needs an equal length for %s", (_case, first, second) => {
        expect(can(first, second)).toBe(false);
        expect(can(first, second, { duration: 0 })).toBe(false);
        expect(can(first, second, { duration: 200 })).toBe(true);
        expect(
            canBeSameArtist(
                { artist: first, duration: 200 },
                { artist: second, duration: 206 },
            ),
        ).toBe(false);
    });

    it.each(DIFFERENT)("rejects %s", (_case, first, second) => {
        expect(can(first, second, { duration: 200 })).toBe(false);
    });

    it("gives the same answer in both directions", () => {
        const artists = [...SAME, ...UNCLEAR, ...DIFFERENT].flatMap(
            ([, first, second]) => [first, second],
        );
        const oneSided = [{}, { duration: 200 }].flatMap((both) =>
            artists.flatMap((first) =>
                artists
                    .filter(
                        (second) =>
                            can(first, second, both) !==
                            can(second, first, both),
                    )
                    .map((second) => [first, second]),
            ),
        );
        expect(oneSided).toEqual([]);
    });

    it("needs an equal length for the composer and the performer of a work", () => {
        const song = (artist: string, title: string, duration: number) => ({
            artist,
            titles: [title],
            duration,
        });
        const composed = song("Clara Lind", "Sonata, Op. 12: II. Adagio", 300);

        expect(
            canBeSameArtist(composed, song("Tomas Varga", "Adagio", 302)),
        ).toBe(true);
        expect(
            canBeSameArtist(composed, song("Tomas Varga", "Adagio", 400)),
        ).toBe(false);
        expect(
            canBeSameArtist(
                song("Clara Lind", "Adagio", 300),
                song("Tomas Varga", "Adagio", 300),
            ),
        ).toBe(false);
    });

    it("trusts an equal ISRC over the names", () => {
        const withIsrc = (first: string | null, second: string | null) =>
            canBeSameArtist(
                { artist: "Mira Holt", isrc: first },
                { artist: "Dex Orlo", isrc: second },
            );

        expect(withIsrc("ZZ-AAA-26-00001", "zzaaa2600001")).toBe(true);
        expect(withIsrc("ZZAAA2600001", "ZZAAA2600002")).toBe(false);
        expect(withIsrc("", "")).toBe(false);
        expect(withIsrc(null, null)).toBe(false);
        expect(withIsrc("0", "0")).toBe(false);
    });
});
