import assert from "node:assert/strict";
import test from "node:test";
import {
    isSameSong,
    qualifiedTitle,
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
        "a remaster with an edition",
        song("Heroes (50th Anniversary Edition, 2017 Re-Mastered)", "A"),
        song("Heroes [2009 Digital Remaster]", "A"),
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
        "a date without leading zeros",
        song("Hurt (Live 1995-1-12)", "A"),
        song("Hurt (Live 1995-01-12)", "A"),
    ],
    [
        "clean versions written in two ways",
        song("Hurt - Clean", "A"),
        song("Hurt (feat. B) [Clean Version]", "A"),
    ],
    [
        "two guests named like a label",
        song("Song (feat. B & Clean Bandit)", "A"),
        song("Song", "A"),
    ],
    [
        "a guest named like a label",
        song("Song (feat. Clean Bandit)", "A"),
        song("Song", "A"),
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
        "a concert of another date, year last",
        song("Hurt (Live 1/12/1995)", "A"),
        song("Hurt (Live 11/2/1995)", "A"),
    ],
    [
        "a concert of another date",
        song("Hurt (Live 1995-1-12)", "A"),
        song("Hurt (Live 1995-11-2)", "A"),
    ],
    [
        "a clean version after a plain guest credit",
        song("Hurt feat. B, Clean Version", "A"),
        song("Hurt [Explicit]", "A"),
    ],
    [
        "a clean remaster with a guest",
        song("Hurt ft. B (2024 Remaster, Clean)", "A"),
        song("Hurt", "A"),
    ],
    [
        "a clean version with a guest",
        song("Hurt (feat. B - Clean Version)", "A"),
        song("Hurt [Explicit]", "A"),
    ],
    [
        "a clean label before a year",
        song("Hurt (Clean 2011 Remaster)", "A"),
        song("Hurt (Explicit)", "A"),
    ],
    [
        "a clean deluxe edition",
        song("Hurt (Clean Deluxe Edition)", "A"),
        song("Hurt", "A"),
    ],
    [
        "a numbered take",
        song("Hurt (Take 2, 2024 Remaster)", "A"),
        song("Hurt", "A"),
    ],
    [
        "two numbered takes",
        song("Hurt (Take 2 - Remastered)", "A"),
        song("Hurt (Take 1 - Remastered)", "A"),
    ],
    [
        "a remastered new recording",
        song("Hurt (Re-Recorded Remastered)", "A"),
        song("Hurt", "A"),
    ],
    [
        "a remastered clean version",
        song("Hurt (Clean Version, 2024 Remaster)", "A"),
        song("Hurt", "A"),
    ],
    [
        "a clean version",
        song("Hurt (Clean)", "A"),
        song("Hurt [Explicit]", "A"),
    ],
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
    [
        "an artist with a longer name",
        song("One", "Drake"),
        song("One", "Nick Drake"),
    ],
    ["a numbered part", song("Wall, Pt. 1", "A"), song("Wall, Pt. 2", "A")],
    [
        "a remastered live version behind dashes",
        song("Hurt - Live - 2011 Remaster", "A"),
        song("Hurt", "A"),
    ],
    ["two remixes", song("Hurt (X Remix)", "A"), song("Hurt (Y Remix)", "A")],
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

test("a separate version label is added once", () => {
    assert.equal(qualifiedTitle("Alive", "Live"), "Alive (Live)");
    assert.equal(qualifiedTitle("Song (Live)", "Live"), "Song (Live)");
    assert.equal(qualifiedTitle("Song"), "Song");
});
