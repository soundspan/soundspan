import {
    foldText,
    readSongTitle,
    withFixedDates,
} from "@soundspan/media-metadata-contract";
import { normalizeForFuzzyMatch } from "../utils/artistNormalization";

/** The MusicBrainz recording fields that name a version. */
export interface RecordingName {
    title: string;
    /** The comment that tells recordings of one title apart. */
    disambiguation: string;
}

// Words of a comment that name no other recording. "Clean" is checked apart.
const USUAL_WORD =
    /^(?:album|anniversary|censored|clean|deluxe|digital|edition|expanded|explicit|main|master(?:ed)?|mono|original|remaster(?:ed)?|standard|stereo|studio|the|version)$/;
// Words of a label that a comment can leave out.
const FILLER = /^(?:at|from|in|on|the)$/;

/**
 * The names to search a song by: without any label, and with the brackets that
 * can be a part of the name, as in "You (Drive Me) Crazy".
 */
export function searchNamesOf(title: string): string[] {
    const { name, text } = readSongTitle(title);
    const names = [name, text.split(/\s+/).join(" ")].filter(Boolean);
    return names.length > 0 ? [...new Set(names)] : [title];
}

/** Single words. A full date stays one word. */
function wordsOf(text: string): string[] {
    const spaced = withFixedDates(text).replace(/[^\p{L}\p{N}\p{M}'’]+/gu, " ");
    return normalizeForFuzzyMatch(spaced).split(" ").filter(Boolean);
}

/** Report a year or a full date. Other numbers can count takes or versions. */
const isDate = (word: string): boolean =>
    /^(?:(?:19|20)\d{2}|\d{6}|\d{8})$/.test(word);

/** Report whether all wanted words stand in the text in the same order. */
function hasInOrder(text: string[], wanted: string[]): boolean {
    let next = 0;
    for (const word of text) if (word === wanted[next]) next += 1;
    return next === wanted.length;
}

const COUNTER =
    /^(?:\d+(?:st|nd|rd|th)?|[a-z]|[ivx]+|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third)$/;
/** Report a word that counts versions, such as "2" in "Take 2" or "II". */
const isCounter = (word = ""): boolean => COUNTER.test(word) && !isDate(word);

/** Report whether every phrase of a comment stands in the labels as a whole. */
function hasSamePhrases(comment: string, labels: string[]): boolean {
    const keep = (words: string[]) =>
        words.filter((word) => !FILLER.test(word));
    const known = ` ${keep(labels).join(" ")} `;
    return withFixedDates(comment)
        .split(/[,;:()[\]/|•]+/)
        .map((phrase) =>
            // A usual word matters only when it names what a number counts.
            keep(wordsOf(phrase)).filter(
                (word, at, words) =>
                    labels.includes(word) || isCounter(words[at + 1]),
            ),
        )
        .every((words) => {
            if (words.length === 0) return true;
            // "version: 2" does not tell what the number counts.
            if (words.length === 1 && isCounter(words[0])) return false;
            return known.includes(` ${words.join(" ")} `);
        });
}

/** Report whether a comment adds nothing that the wanted labels do not say. */
function isUnderstood(comment: string[], labels: string[]): boolean {
    const hasDate = labels.some(isDate);
    return comment.every(
        (word) =>
            labels.includes(word) ||
            USUAL_WORD.test(word) ||
            (isDate(word) && !hasDate),
    );
}

/**
 * Report whether a recording is the wanted song in the wanted version. The
 * version stands in its title or in its comment. Any word of the comment that
 * the version labels of the wanted title do not explain is a doubt, also the
 * name of a guest, and then this is not the song.
 */
export function isWantedRecording(
    wanted: string,
    { title, disambiguation }: RecordingName,
): boolean {
    const want = readSongTitle(wanted);
    const found = readSongTitle(title);
    const comment = wordsOf(disambiguation);
    const isClean =
        found.isClean ||
        comment.includes("clean") ||
        comment.includes("censored");
    if (want.isClean !== isClean) return false;

    const labels = want.versions.flatMap(wordsOf);
    if (!isUnderstood(comment, labels)) return false;
    // "Part 2" is no part of "Part 1, Take 2", although it knows both words.
    if (!hasSamePhrases(disambiguation, labels)) return false;
    if (foldText(found.text) === foldText(want.text)) return true;
    return (
        foldText(found.text) === foldText(want.name) &&
        hasInOrder(
            comment,
            labels.filter((word) => !FILLER.test(word)),
        )
    );
}
