const test = require("node:test");
const assert = require("node:assert/strict");

const {
    readSongTitle,
    songTitleKey,
    songVersionKey,
} = require("../dist/index.js");

const same = [
    ["T.N.T.", "TNT"],
    ["Jóga", "Joga"],
    ["Us & Them", "Us and Them"],
    ["Heroes - 2017 Remaster", "Heroes"],
    ["Heroes - 2011 Remaster - Deluxe Edition", "Heroes"],
    ["Heroes (50th Anniversary Edition, 2017 Re-Mastered)", "Heroes"],
    ["Hurt (Album Version)", "Hurt [Explicit]"],
    ["Hurt (Special Edition)", "Hurt (Limited Edition)"],
    ["Hurt (Super Deluxe Edition)", "Hurt (Collector’s Edition)"],
    ["Hurt (50th Anniversary)", "Hurt (Bonus Track)"],
    ["Hurt (feat. B Clean)", "Hurt (Clean)"],
    ["Hurt (feat. Clean Bandit)", "Hurt [Explicit]"],
    ["Heroes (Digitally Remastered)", "Heroes (Remastered in 2017)"],
    ["Umbrella (feat. JAY-Z)", "Umbrella ft. Jay-Z"],
    ["Umbrella (feat. A, B & C)", "Umbrella"],
    ["Umbrella (feat. B, Album Version)", "Umbrella"],
    ["Umbrella feat. B - 2024 Remaster", "Umbrella"],
    ["Umbrella   feat. B   -   2024 Remaster", "Umbrella"],
    ["Hurt (X Remix feat. B)", "Hurt (X Remix feat B)"],
    ["Hurt (Remix feat. B)", "Hurt (feat. B) (Remix)"],
    ["Hurt (Live, feat. B)", "Hurt (feat. B) [Live]"],
    ["Hurt (Live, feat. B, 2011 Remaster)", "Hurt (Live)"],
    ["Hurt - Remix feat. B", "Hurt (feat. B) (Remix)"],
    ["Hurt (Live ft. B & C)", "Hurt (feat. B & C) [Live]"],
    ["Hurt (Album Version feat. B)", "Hurt"],
    ["Song (feat. Clean Bandit)", "Song"],
    ["Song (feat. B, Two Door Cinema Club)", "Song"],
    ["Song (feat. B & Clean Bandit)", "Song"],
    ["Song (feat. Little Mix)", "Song"],
    ["Song (feat. B, Little Mix)", "Song"],
    ["Song (feat. Live)", "Song"],
    ["Hurt - Clean", "Hurt (feat. B) [Clean Version]"],
    ["Hurt - X Remix", "Hurt (X Remix)"],
    ["Don't You (Forget About Me)", "Don't You Forget About Me"],
    ["(Sittin' On) The Dock", "Sittin' On The Dock"],
    ["Hurt (Live 1995-1-12)", "Hurt (Live 1995-01-12)"],
];

const different = [
    ["Hurt (Live)", "Hurt"],
    ["Hurt (Live, 2011 Remaster)", "Hurt"],
    ["Hurt (feat. B Clean)", "Hurt (feat. B)"],
    ["Hurt (Remix feat. B)", "Hurt"],
    ["Hurt (Live feat. B at Wembley)", "Hurt (Live feat. B at Leeds)"],
    ["Hurt (Live feat. B, Wembley, 1992)", "Hurt (Live feat. B, Leeds, 1993)"],
    ["Hurt (Live feat. B, Wembley)", "Hurt (Live)"],
    [
        "Hurt (Live, feat. B, Wembley, 1992)",
        "Hurt (Live, feat. B, Leeds, 1993)",
    ],
    ["Hurt (Live feat. B @ Wembley)", "Hurt (Live feat. B @ Leeds)"],
    ["Hurt (Live, feat. B at Wembley)", "Hurt (Live, feat. B at Leeds)"],
    ["Hurt (Live, feat. B @ Wembley)", "Hurt (Live, feat. B @ Leeds)"],
    ["Hurt - Live feat. B at Wembley", "Hurt - Live feat. B at Leeds"],
    ["Hurt - Live feat. B, 1992", "Hurt - Live feat. B, 1993"],
    ["Hurt (feat. B, DJ Rework, Extended)", "Hurt (feat. B, DJ Rework, Radio)"],
    ["Hurt (Remix feat. B Clean)", "Hurt (Remix)"],
    ["Hurt (Special Version)", "Hurt"],
    ["Hurt (Anniversary)", "Hurt"],
    ["Hurt (Live, 50th Anniversary)", "Hurt"],
    ["Hurt (Special Edition Remix)", "Hurt"],
    ["Hurt (Live, Super Deluxe Edition)", "Hurt"],
    ["Hurt (Live, Digitally Remastered in 2011)", "Hurt"],
    ["Hurt feat. B - Live", "Hurt"],
    ["Hurt feat. B (Remix)", "Hurt"],
    ["Hurt (feat. B - Live)", "Hurt"],
    ["Hurt (feat. B, Radio Version)", "Hurt"],
    ["Hurt (feat. B, Club Dub)", "Hurt (feat. B, Vocal Dub)"],
    ["Hurt (feat. B, Piano Version)", "Hurt"],
    ["Hurt (feat. B, DJ A Rework)", "Hurt (feat. B, Piano Version)"],
    ["Hurt (feat. B Remix)", "Hurt"],
    ["Hurt (feat. B, Acapella)", "Hurt (feat. B)"],
    ["Hurt (feat. B, Speed Up)", "Hurt (feat. B)"],
    ["Hurt (feat. B, Spedup)", "Hurt (feat. B)"],
    ["Hurt (feat. B, Backing Track)", "Hurt (feat. B, Censored)"],
    ["Hurt (feat. B) (Some Rare Note)", "Hurt (feat. B)"],
    ["Hurt (feat. B, A-Cappella)", "Hurt (feat. B)"],
    ["Hurt (feat. B, X Mashup)", "Hurt (feat. B, Y Mash-Up)"],
    ["Hurt (feat. B, Chopped & Screwed)", "Hurt (feat. B, Reimagined)"],
    ["Hurt (feat. B, A Capella)", "Hurt"],
    ["Hurt (feat. B, Stripped)", "Hurt (feat. B, Piano)"],
    ["Hurt (feat. B, Rework by X)", "Hurt (feat. B, Rework by Y)"],
    ["Hurt (feat. B, Flip by X)", "Hurt (feat. B)"],
    ["Hurt (Live 1/12/95)", "Hurt (Live 11/2/95)"],
    ["Hurt (feat. B, X RMX)", "Hurt (feat. B, Y RMX)"],
    ["Hurt (Live feat. B / Wembley)", "Hurt (Live feat. B / Leeds)"],
    ["Hurt (Live feat. B: Wembley)", "Hurt (Live)"],
    ["Hurt (feat. B, Remixed by X)", "Hurt (feat. B)"],
    ["Hurt (feat. B, Remixed by X)", "Hurt (feat. B, Remixed by Y)"],
    ["Hurt (feat. B, Reworked by X)", "Hurt (feat. B)"],
    [
        "Hurt (feat. B, Live at Wembley, 1992)",
        "Hurt (feat. B, Live at Wembley, 1993)",
    ],
    ["Hurt (feat. Little Mix) [Live]", "Hurt"],
    ["Hurt (feat. B - Take 1)", "Hurt (feat. B - Take 2)"],
    ["Hurt (Take 2, 2024 Remaster)", "Hurt"],
    ["Hurt (Demo, 2024 Remaster)", "Hurt"],
    ["Hurt (Re-Recorded Remastered)", "Hurt"],
    ["Hurt (Clean)", "Hurt [Explicit]"],
    ["Hurt (feat. B - Clean Version)", "Hurt [Explicit]"],
    ["Hurt feat. B, Clean Version", "Hurt"],
    ["Hurt (feat. B Clean Version)", "Hurt"],
    ["Hurt (feat. A, B Clean Version)", "Hurt [Explicit]"],
    ["夜に駆ける", "夜に"],
    ["Hurt (Clean 2011 Remaster)", "Hurt"],
    ["Hurt ft. B (2024 Remaster, Clean)", "Hurt"],
    ["Hurt (Live 1995-1-12)", "Hurt (Live 1995-11-2)"],
    ["Hurt (Live 1/12/1995)", "Hurt (Live 11/2/1995)"],
    ["÷", "×"],
];

for (const [a, b] of same)
    test(`"${a}" and "${b}" are one song`, () => {
        assert.equal(songTitleKey(a), songTitleKey(b));
    });

for (const [a, b] of different)
    test(`"${a}" and "${b}" are two songs`, () => {
        assert.notEqual(songTitleKey(a), songTitleKey(b));
    });

test("names only the version of a title", () => {
    for (const [title, version] of [
        ["Song", ""],
        ["Song (feat. B) [2011 Remaster]", ""],
        ["Song - Demo", "demo"],
        ["Song (feat. B - Radio Version)", "radio"],
        ["Song (Clean Version)", ":clean"],
    ])
        assert.equal(songVersionKey(title), version, title);
});

test("a long title without an end does not block", () => {
    const started = Date.now();
    for (const part of [" - (clean", " feat. ", "((", "a - ", " ", "\t", " -"])
        songTitleKey("Song" + part.repeat(100_000) + "x");
    assert.ok(Date.now() - started < 1_000);
});

function assertApart(titleOf) {
    const title = titleOf("Wembley");
    assert.notEqual(songTitleKey(title), songTitleKey(titleOf("Leeds")), title);
}

test("concerts with a guest stay apart in every spelling", () => {
    const labels = [
        (label) => `Hurt (${label})`,
        (label) => `Hurt [${label}]`,
        (label) => `Hurt - ${label}`,
        (label) => `Hurt – ${label}`,
    ];
    const places = [" at ", " @ ", ", ", " in ", " / ", ": ", " - ", " from "];
    for (const label of labels)
        for (const guest of ["feat. B", "ft. B & C"])
            for (const place of places)
                for (const start of [
                    `Live ${guest}`,
                    `Live, ${guest}`,
                    `Live - ${guest}`,
                    `Live / ${guest}`,
                    `${guest}, Live`,
                ])
                    assertApart((city) => label(start + place + city));
    for (const guest of ["feat. B", "ft. B & C"])
        for (const place of places) {
            assertApart((city) => `Hurt - Live (${guest}${place}${city})`);
            assertApart((city) => `Hurt (Live) [${guest}${place}${city}]`);
            assertApart((city) => `Hurt (${guest}${place}${city}) [Live]`);
        }
});

test("a guest credited as (with A) names the same song", () => {
    const key = songTitleKey("luther");
    for (const title of [
        "luther (with SZA)",
        "luther [With SZA & B]",
        "luther (with Little Mix)",
    ])
        assert.equal(songTitleKey(title), key);
    assert.equal(
        songTitleKey("Song (with B) [Live]"),
        songTitleKey("Song (Live)"),
    );
    // An arrangement is another recording, and a title can have the word.
    for (const title of [
        "luther (with Strings)",
        "luther (with the London Symphony Orchestra)",
        "luther (With Lyrics)",
        "luther (with Acoustic Guitar)",
        "luther (with Live Audience)",
        "luther (with Horns)",
        "luther [with Saxophone]",
        "luther (with Reverb)",
        "luther (with Instrumental Backing)",
    ])
        assert.notEqual(songTitleKey(title), key);
    assert.equal(
        readSongTitle("With or Without You").name,
        "With or Without You",
    );
});
