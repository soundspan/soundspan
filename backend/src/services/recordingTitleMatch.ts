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

/** The song name without labels. It finds every version of the song. */
export function songNameOf(title: string): string {
    return readSongTitle(title).name || title;
}

/** Single words. A full date stays one word. */
function wordsOf(text: string): string[] {
    const spaced = withFixedDates(text).replace(/[^\p{L}\p{N}\p{M}'’]+/gu, " ");
    return normalizeForFuzzyMatch(spaced).split(" ").filter(Boolean);
}

/** Report a year or a full date. Other numbers can count takes or versions. */
const isDate = (word: string): boolean =>
    /^(?:(?:19|20)\d{2}|\d{8})$/.test(word);

/** Report whether all wanted words stand in the text in the same order. */
function hasInOrder(text: string[], wanted: string[]): boolean {
    let next = 0;
    for (const word of text) if (word === wanted[next]) next += 1;
    return next === wanted.length;
}

/** Report whether every phrase of a comment stands in the labels as a whole. */
function hasSamePhrases(comment: string, labels: string[]): boolean {
    const isLabel = (word: string) => labels.includes(word);
    const known = ` ${labels.filter((word) => !FILLER.test(word)).join(" ")} `;
    return withFixedDates(comment)
        .split(/[,;:()[\]/|•]+/)
        .map((phrase) =>
            wordsOf(phrase).filter(
                (word) => isLabel(word) && !FILLER.test(word),
            ),
        )
        .every(
            (words) =>
                words.length === 0 || known.includes(` ${words.join(" ")} `),
        );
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
