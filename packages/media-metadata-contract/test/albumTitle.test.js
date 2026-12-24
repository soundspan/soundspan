const test = require("node:test");
const assert = require("node:assert/strict");

const { withoutAlbumEditions } = require("../dist/index.js");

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
