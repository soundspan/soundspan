import assert from "node:assert/strict";
import test from "node:test";
import {
    isSameSong,
    isSameVersion,
    sharesArtist,
    type SongFacts,
} from "../../features/search/songIdentity";

function song(
    title: string,
    artist: string,
    durationSec?: number,
    isrc?: string,
): SongFacts {
    return { title, artist, durationSec, isrc };
}

const same: [string, SongFacts, SongFacts][] = [
    ["case and punctuation", song("T.N.T.", "AC/DC"), song("TNT", "ac dc")],
    ["accents", song("Jóga", "Björk"), song("Joga", "Bjork")],
    ["ampersands", song("Us & Them", "A"), song("Us and Them", "A")],
    [
        "a remaster",
        song("Heroes - 2017 Remaster", "David Bowie"),
        song("Heroes", "David Bowie"),
    ],
    [
        "a bracketed edition",
        song("Hurt (Album Version)", "Nine Inch Nails"),
        song("Hurt [Explicit]", "Nine Inch Nails"),
    ],
    [
        "guest credits",
        song("Umbrella (feat. JAY-Z)", "Rihanna"),
        song("Umbrella ft. Jay-Z", "Rihanna"),
    ],
    [
        "a shorter artist list with the same length",
        song("Shallow", "Lady Gaga & Bradley Cooper", 216),
        song("Shallow", "Lady Gaga", 215),
    ],
    [
        "one ISRC under two titles",
        song("Song", "A", 200, "X1"),
        song("Song (Titel)", "A", 200, "X1"),
    ],
];

for (const [name, a, b] of same)
    test(`treats ${name} as the same song`, () => {
        assert.equal(isSameSong(a, b), true);
        assert.equal(isSameSong(b, a), true);
    });

const different: [string, SongFacts, SongFacts][] = [
    ["a live version", song("Hurt (Live)", "A"), song("Hurt", "A")],
    [
        "a remastered live version",
        song("Hurt (Live, 2011 Remaster)", "A"),
        song("Hurt", "A"),
    ],
    ["a remix", song("Hurt - X Remix", "A"), song("Hurt", "A")],
    [
        "a live version with a guest",
        song("Hurt feat. B - Live", "A"),
        song("Hurt", "A"),
    ],
    [
        "a remix with a guest",
        song("Hurt feat. B (Remix)", "A"),
        song("Hurt", "A"),
    ],
    [
        "a version inside the guest brackets",
        song("Hurt (feat. B - Live)", "A"),
        song("Hurt", "A"),
    ],
    ["another artist", song("Hurt", "Johnny Cash"), song("Hurt", "NIN")],
    ["a clearly longer cut", song("Hurt", "A", 200), song("Hurt", "A", 260)],
    ["titles in another script", song("愛", "A"), song("夢", "A")],
    ["symbol titles", song("÷", "Ed Sheeran"), song("×", "Ed Sheeran")],
    [
        "a shorter artist list without lengths",
        song("Shallow", "Lady Gaga & Bradley Cooper"),
        song("Shallow", "Lady Gaga"),
    ],
];

for (const [name, a, b] of different)
    test(`keeps ${name} separate`, () => {
        assert.equal(isSameSong(a, b), false);
        assert.equal(isSameSong(b, a), false);
    });

test("versions agree only when they are the same kind, and remixes by name", () => {
    const agree: [string, string][] = [
        ["Song", "Song (2011 Remaster)"],
        ["Song (Live)", "Song - Live at Wembley"],
        ["Song (X Remix)", "Song - X Remix"],
        ["Live Forever", "Live Forever"],
    ];
    const differ: [string, string][] = [
        ["Song", "Song (Live)"],
        ["Song (Live)", "Song (Remix)"],
        ["Song (X Remix)", "Song (Y Remix)"],
        ["Song (Acoustic)", "Song (Demo)"],
    ];
    for (const [a, b] of agree) assert.equal(isSameVersion(a, b), true, a + b);
    for (const [a, b] of differ)
        assert.equal(isSameVersion(a, b), false, a + b);
});

test("credits share an artist with or without guests", () => {
    assert.equal(sharesArtist("Rihanna", "Rihanna feat. JAY-Z"), true);
    assert.equal(sharesArtist("A & B", "A, C"), true);
    assert.equal(sharesArtist("Johnny Cash", "Nine Inch Nails"), false);
});
