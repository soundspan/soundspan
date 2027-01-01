/**
 * Decides whether two songs can be by the same artist. Matchers use it as a
 * veto: an equal title never makes up for a clearly different artist. In doubt
 * the song passes, and the score of the matcher decides.
 */
import * as fuzz from "fuzzball";
import {
    artistNames,
    canonicalizeVariousArtists,
    extractPrimaryArtist,
    VARIOUS_ARTISTS_CANONICAL,
} from "./artistNormalization";
import { normalizeNameText, toComparableText } from "./nameText";

/** Who a source names for a song, and what else can confirm the recording. */
export interface SongCredit {
    /** One credit, or every name that the source gives. */
    artist: string | readonly string[];
    titles?: readonly string[];
    /** Seconds. Zero and missing mean unknown. */
    duration?: number | null;
    isrc?: string | null;
}

/** One name: its spellings without spaces, and its different words. */
interface ArtistName {
    keys: readonly string[];
    words: readonly string[];
}

const MAX_CREDIT_LENGTH = 300;
const MIN_ISRC_LENGTH = 8;
/** Copies of one recording rarely differ more between sources. */
const SAME_RECORDING_SECONDS = 5;
const SIMILAR_SPELLING = 85;
const MIN_SPELLING_LENGTH = 5;
const UNKNOWN_NAMES = new Set(["unknown", "unknown artist"]);
/** Credits that hide the artist, such as soundtracks and musical casts. */
const COLLECTIVE = /\b(?:soundtracks?|cast of|\S+ cast)\b/u;
/** Words that many unrelated names and credits have. */
const COMMON_WORDS = new Set(
    "the and of band feat ft featuring with".split(" "),
);
/** A catalogue number or key in a title, which composed works have. */
const WORK_TITLE =
    /\b(?:op|opus|no|bwv|kv?|hwv|rv)\.?\s?\d|\bin [a-g](?:[ -](?:flat|sharp))? (?:major|minor)\b/iu;

function comparable(text: string): string {
    return toComparableText(normalizeNameText(text));
}

function nameWords(text: string): string[] {
    const words = comparable(text).split(" ").filter(Boolean);
    const own = words.filter((word) => !COMMON_WORDS.has(word));
    // "The The" has only common words.
    return own.length > 0 ? own : words;
}

/** Artists write letters as signs, as in "P!nk" and "A$AP". */
function toName(text: string): ArtistName {
    const spelled = text.replace(/!(?=\p{L})/gu, "i").replace(/\$/g, "s");
    const words = nameWords(spelled);
    return {
        keys: [words.join(""), nameWords(text).join("")],
        words: [...new Set(words)],
    };
}

function creditTexts(song: SongCredit): string[] {
    return [song.artist]
        .flat()
        .map((text) => text.slice(0, MAX_CREDIT_LENGTH))
        .filter((text) => text.trim());
}

/** Report whether a credit is missing or collective, and names no artist. */
export function namesNobody(song: SongCredit): boolean {
    const texts = creditTexts(song);
    return (
        texts.length === 0 ||
        texts.some(
            (text) =>
                UNKNOWN_NAMES.has(comparable(text)) ||
                COLLECTIVE.test(comparable(text)) ||
                canonicalizeVariousArtists(text) === VARIOUS_ARTISTS_CANONICAL,
        )
    );
}

function haveEqualName(
    names: readonly ArtistName[],
    others: readonly ArtistName[],
): boolean {
    const keys = new Set(others.flatMap((other) => other.keys));
    return names.some((name) => name.keys.some((key) => keys.has(key)));
}

/** One name has all words of the other, which has at least `minWords`. */
function contains(a: ArtistName, b: ArtistName, minWords: number): boolean {
    const [short, long] = [a.words, b.words].sort(
        (first, second) => first.length - second.length,
    );
    return (
        short.length >= minWords && short.every((word) => long.includes(word))
    );
}

function areClose(name: ArtistName, other: ArtistName): boolean {
    if (contains(name, other, 1)) return true;
    const [first, second] = [name.keys[0], other.keys[0]];
    if (!/\p{L}/u.test(first) || !/\p{L}/u.test(second)) return false;
    // Names without a common alphabet can only be translated.
    const isLatin = (key: string) => /\p{Script=Latin}/u.test(key);
    return (
        isLatin(first) !== isLatin(second) ||
        (Math.min(first.length, second.length) >= MIN_SPELLING_LENGTH &&
            fuzz.ratio(first, second) >= SIMILAR_SPELLING)
    );
}

/** `unclear` names need an equal length as a second sign. */
function compareArtists(
    first: SongCredit,
    second: SongCredit,
): "same" | "unclear" | "different" {
    if (namesNobody(first) || namesNobody(second)) return "same";
    const [names, others] = [first, second].map((song) => {
        const text = creditTexts(song).join(", ").toLowerCase();
        const credit = text.replace(/[()[\]]/g, " ");
        return {
            // What the exact tiers of the matchers compare.
            written: comparable(text),
            // Who the song is by, unlike the other artists of the credit.
            main: [credit, extractPrimaryArtist(credit)].map(toName),
            all: artistNames(credit).map(toName),
        };
    });
    const isSame =
        names.written === others.written ||
        haveEqualName(names.main, others.all) ||
        haveEqualName(others.main, names.all) ||
        // One word can be a part of any name.
        names.main.some((name) =>
            others.main.some((other) => contains(name, other, 2)),
        );
    if (isSame) return "same";
    // The library often names the composer and a provider the performer.
    const isUnclear =
        [first, second].some((song) =>
            song.titles?.some((title) => WORK_TITLE.test(title)),
        ) ||
        names.all.some((name) =>
            others.all.some((other) => areClose(name, other)),
        );
    return isUnclear ? "unclear" : "different";
}

/** Report whether both songs carry the code of one recording. */
export function hasSameIsrc(first: SongCredit, second: SongCredit): boolean {
    const [isrc, other] = [first, second].map((song) =>
        (song.isrc ?? "").toUpperCase().replace(/[^A-Z0-9]/g, ""),
    );
    return isrc.length >= MIN_ISRC_LENGTH && isrc === other;
}

/**
 * Report whether two songs can be by the same artist. The order of the songs
 * does not matter. An equal ISRC decides even when the names differ, as a
 * romanized name does. An unknown artist is not different.
 */
export function canBeSameArtist(
    first: SongCredit,
    second: SongCredit,
): boolean {
    if (hasSameIsrc(first, second)) return true;
    const result = compareArtists(first, second);
    if (result !== "unclear") return result === "same";
    return (
        !!first.duration &&
        !!second.duration &&
        Math.abs(first.duration - second.duration) <= SAME_RECORDING_SECONDS
    );
}
