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

// Words of a comment that name no other recording.
const USUAL_WORD =
    /^(?:album|edition|main|mono|original|standard|stereo|studio|the|version)$/;
// Any other sign than those inside names ends a field of a comment.
const FIELD_END = /[^\p{L}\p{N}\p{M}\s'’&.+#‑-]|\s[-–—]\s/u;
// Words of a label that a comment can leave out.
const FILLER = /^(?:a|at|from|in|on|the|version)$/;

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

/** Read each field of a comment by itself. A guest never hides the next one. */
function readComment(comment: string): { words: string[]; isClean: boolean } {
    const fields = withFixedDates(comment)
        .replace(/\bcensored\b/gi, "clean")
        .split(FIELD_END)
        .map((field) => readSongTitle(`x (${field.trim()})`));
    return {
        words: fields.flatMap(({ versions }) => versions.flatMap(wordsOf)),
        isClean: fields.some(({ isClean }) => isClean),
    };
}

/** Report whether a comment adds nothing that the wanted label does not say. */
function isUnderstood(comment: string[], label: string[]): boolean {
    const hasDate = label.some(isDate);
    return comment.every(
        (word) =>
            label.includes(word) ||
            USUAL_WORD.test(word) ||
            (isDate(word) && !hasDate),
    );
}

/**
 * Report whether a recording is the wanted song in the wanted version. The
 * version stands in its title or in its comment. Any word of the comment that
 * the wanted title does not explain is a doubt, and then this is not the song.
 */
export function isWantedRecording(
    wanted: string,
    { title, disambiguation }: RecordingName,
): boolean {
    const want = readSongTitle(wanted);
    const found = readSongTitle(title);
    const comment = readComment(disambiguation);
    if (want.isClean !== (found.isClean || comment.isClean)) return false;

    const label = want.versions.flatMap(wordsOf);
    if (!isUnderstood(comment.words, label)) return false;
    if (foldText(found.text) === foldText(want.text)) return true;
    return (
        foldText(found.text) === foldText(want.name) &&
        label.every((word) => FILLER.test(word) || comment.words.includes(word))
    );
}
