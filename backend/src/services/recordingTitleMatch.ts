import {
    foldText,
    namesOtherVersion,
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
    /^(?:album|edition|main|mono|original|single|standard|stereo|studio|the|version|\d+)$/;
// Words of a live label that name no place or date.
const FILLER = new Set(["a", "at", "from", "in", "on", "the", "version"]);

/** The song name without labels. It finds every version of the song. */
export function songNameOf(title: string): string {
    return readSongTitle(title).name || title;
}

/** Single words. A full date stays one word. */
function wordsOf(text: string): string[] {
    const spaced = withFixedDates(text).replace(/[^\p{L}\p{N}\p{M}'’]+/gu, " ");
    return normalizeForFuzzyMatch(spaced).split(" ").filter(Boolean);
}

const isDate = (word: string): boolean => /^\d+$/.test(word);

/** The place in a live label or comment field, without dates and versions. */
function placeOf(text: string): string {
    return wordsOf(text)
        .filter((word) => !FILLER.has(word) && !isDate(word))
        .filter((word) => !namesOtherVersion(word))
        .join(" ");
}

/** Report whether a comment names a place as one field or as fields in a row. */
function namesPlace(fields: readonly string[], place: string): boolean {
    const places = fields.map(placeOf).filter(Boolean);
    return places.some((_field, start) =>
        places.some(
            (_end, end) => places.slice(start, end + 1).join(" ") === place,
        ),
    );
}

/** Report whether comment fields confirm every detail of a live label. */
function confirmsLiveLabel(label: string, fields: readonly string[]): boolean {
    const confirmed = new Set(
        fields
            .flatMap(wordsOf)
            // A label can name the whole date or only its year.
            .flatMap((word) =>
                /^\d{8}$/.test(word)
                    ? [word, word.slice(0, 4), word.slice(4)]
                    : [word],
            ),
    );
    const facts = wordsOf(label).filter(
        (word) => isDate(word) || namesOtherVersion(word),
    );
    const place = placeOf(label);
    return (
        facts.every((fact) => confirmed.has(fact)) &&
        (place === "" || namesPlace(fields, place))
    );
}

/** Report whether a comment field names a version that the song title lacks. */
function isForeign(field: string, label: string, isLive: boolean): boolean {
    const known = new Set(wordsOf(label));
    const rest = wordsOf(field).filter((word) => !known.has(word));
    // A live comment also names places, so only version words are a doubt.
    return isLive
        ? namesOtherVersion(rest.join(" "))
        : rest.some((word) => !USUAL_WORD.test(word));
}

/**
 * Report whether a recording is the wanted song in the wanted version. Most
 * versions stand in the title. MusicBrainz names a live one in the comment. Any
 * comment that is not understood is a doubt, and then this is not the song.
 */
export function isWantedRecording(
    wanted: string,
    { title, disambiguation }: RecordingName,
): boolean {
    const want = readSongTitle(wanted);
    const found = readSongTitle(title);
    const comment = readSongTitle(
        `x (${disambiguation.replace(/\bcensored\b/gi, "clean").replace(/[()[\]]/g, ", ")})`,
    );
    if (want.isClean !== (found.isClean || comment.isClean)) return false;

    const label = want.versions.join(", ");
    const isLive = wordsOf(label).includes("live");
    const fields = comment.versions.flatMap((field) => field.split(":"));
    if (fields.some((field) => isForeign(field, label, isLive))) return false;
    if (foldText(found.text) === foldText(want.text)) return true;
    return (
        isLive &&
        foldText(found.text) === foldText(want.name) &&
        confirmsLiveLabel(label, fields)
    );
}
