const test = require("node:test");
const assert = require("node:assert/strict");

const { foldText, withoutAlbumEditions } = require("../dist/index.js");

for (const [title, name] of [
    ["Record", "Record"],
    ["Record (Deluxe Edition)", "Record"],
    ["Record [2011 Remaster] (Deluxe)", "Record"],
    ["Record - 25th Anniversary Edition", "Record"],
    ["Record – Deluxe Edition – 2011 Remaster", "Record"],
    ["Record (Deluxe Edition, 2011)", "Record (2011)"],
    ["Live at Wembley - 1986 - 2011 Remaster", "Live at Wembley - 1986"],
    ["Live at Wembley (Remastered) - 1986", "Live at Wembley - 1986"],
    ["Record (Remastered & Expanded)", "Record"],
    ["Record (Remastered/Expanded)", "Record"],
    ["Record (Live, 2011 Remaster)", "Record (Live)"],
    ["Record (Deluxe Edition [2011 Remaster])", "Record"],
    ["Record (Live [2011 Remaster])", "Record (Live)"],
    ["Record (Live (at Wembley))", "Record (Live (at Wembley))"],
    ["Record (Live/Remastered)", "Record (Live)"],
    ["Record (Live – 2011 Remaster)", "Record (Live)"],
    ["Record - Live, 2011 Remaster", "Record - Live"],
    ["Record (2011 Remaster) [Live]", "Record (Live)"],
    ["Record (Live) [Deluxe Edition]", "Record (Live)"],
    ["Record (Live & Unplugged, Deluxe)", "Record (Live & Unplugged)"],
    ["Record (Live 1995-2-3, Deluxe)", "Record (Live 1995-2-3)"],
    ["Live 1995-02-03 (2011 Remaster)", "Live 1995-02-03"],
    ["Record (Live 11/2/1995, Deluxe)", "Record (Live 11/2/1995)"],
    ["Live - 12/31/1995 Remastered", "Live - 12/31/1995 Remastered"],
    ["Live - 12/31/1995, Remastered", "Live - 12/31/1995"],
    ["Live - 12/31/1995/Remastered", "Live - 12/31/1995"],
    ["Live (Part 1/2)", "Live (Part 1/2)"],
    ["Simon & Garfunkel", "Simon & Garfunkel"],
    ["1989", "1989"],
    ["1989 - 2014", "1989 - 2014"],
    ["(Deluxe Edition)", "(Deluxe Edition)"],
])
    test(`reads ${title} as ${name}`, () => {
        assert.equal(withoutAlbumEditions(title), name);
    });

test("a long title without an end does not block", { timeout: 5_000 }, () => {
    for (const part of [" - (deluxe", " - ", "((", " ", "/", " & "])
        withoutAlbumEditions("Record" + part.repeat(100_000) + "x");
});

test("concerts stay apart next to an edition in every spelling", () => {
    const concerts = [
        ["1986", "1992"],
        ["12/31/1995", "12/31/1996"],
        ["1995-02-03", "1995-03-02"],
        ["1/12/95", "11/2/95"],
        ["Wembley", "Leeds"],
    ];
    const spellings = [
        (concert, edition) => `Live - ${concert} - ${edition}`,
        (concert, edition) => `Live – ${concert} – ${edition}`,
        (concert, edition) => `Live (${concert}, ${edition})`,
        (concert, edition) => `Live (${edition}, ${concert})`,
        (concert, edition) => `Live (${concert} - ${edition})`,
        (concert, edition) => `Live (${concert}/${edition})`,
        (concert, edition) => `Live (${concert} & ${edition})`,
        (concert, edition) => `Live (${concert}) (${edition})`,
        (concert, edition) => `Live (${edition}) [${concert}]`,
        (concert, edition) => `Live (${concert} [${edition}])`,
        (concert, edition) => `Live ${concert} (${edition})`,
    ];
    const keyOf = (title) => foldText(withoutAlbumEditions(title));
    for (const [first, second] of concerts)
        for (const edition of ["2011 Remaster", "Deluxe Edition", "Remastered"])
            for (const spell of spellings)
                assert.notEqual(
                    keyOf(spell(first, edition)),
                    keyOf(spell(second, edition)),
                    spell(first, edition),
                );
    for (const edition of ["2011 Remaster", "Deluxe Edition"])
        assert.notEqual(
            keyOf(`Live - 1986 ${edition}`),
            keyOf(`Live - 1992 ${edition}`),
        );
});
