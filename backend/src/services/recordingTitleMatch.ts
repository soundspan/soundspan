import {
    normalizeForExactKey,
    normalizeForFuzzyMatch,
} from "../utils/artistNormalization";
import { CLEAN_LABEL } from "../utils/cleanLabel";
import { compactDates, datesToYears } from "../utils/compactDates";
import { stripNarrowEdition } from "./remoteAlbumMbidMatch";

/** The MusicBrainz recording fields that name a version. */
export interface RecordingName {
    title: string;
    /** The comment that tells recordings of one title apart. */
    disambiguation: string;
}

// Words that name a different recording of a song.
const VERSION_WORDS =
    /\b(?:live|remix|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged|re-?record(?:ed|ing)|alternat(?:e|ive)|outtake|rehearsal|cover|nightcore|sped[ -]up|slowed)\b/gi;
const GUEST_CREDIT = /\s*[([](?:feat|ft|featuring)\b[^()[\]]*[)\]]/gi;
// A label is a part in brackets or after a dash. Other words are the song name.
const LABEL = /\s*[([]([^()[\]]*)[)\]]|\s-\s+(.+)$/g;
// Words of a comment that name no other recording. "Clean" is checked apart.
const USUAL_WORDS = new Set(
    "album clean censored digital edition explicit main master mastered mono original remaster remastered single standard stereo studio the version".split(
        " ",
    ),
);
const PLAIN_GUEST = /\b(?:feat|ft|featuring)\b\.? [^,;:]*/gi;
// Words of a live label that name no place or date.
const FILLER = new Set(["a", "at", "from", "in", "on", "the", "version"]);

function versionWords(text: string): string[] {
    return (text.match(VERSION_WORDS) ?? []).map((word) => word.toLowerCase());
}

/** Drop guest credits, except one that also names a version. */
function withoutGuests(title: string): string {
    return title.replace(GUEST_CREDIT, (credit) =>
        versionWords(credit).length > 0 ? credit : "",
    );
}

function titleKey(title: string): string {
    const plain = stripNarrowEdition(compactDates(withoutGuests(title)));
    // Titles such as "÷" have no letters, so compare them as written.
    return normalizeForExactKey(plain) || title.trim();
}

/** Split a title into the song name and the labels that name a version. */
function splitVersion(title: string): { name: string; label: string } {
    const labels: string[] = [];
    const name = withoutGuests(title).replace(
        LABEL,
        (part, bracketed?: string, dashed?: string) => {
            const label = bracketed ?? dashed ?? "";
            if (versionWords(label).length === 0) return part;
            labels.push(label);
            return "";
        },
    );
    return { name, label: labels.join(" ") };
}

/** The song name without version labels. It finds a live recording as well. */
export function songNameOf(title: string): string {
    return splitVersion(title).name.trim() || title;
}

/** Single words. A full date stays one word. */
function detailWords(text: string): string[] {
    const spaced = compactDates(text).replace(/[^\p{L}\p{N}\p{M}'’]+/gu, " ");
    return normalizeForFuzzyMatch(spaced).split(" ").filter(Boolean);
}

/** The place in a live label or comment field, without dates and versions. */
function placeOf(text: string): string {
    return detailWords(text)
        .filter((word) => !FILLER.has(word) && !/^\d+$/.test(word))
        .filter((word) => versionWords(word).length === 0)
        .join(" ");
}

/** Report whether a comment names a place as one field or as fields in a row. */
function namesPlace(comment: string, place: string): boolean {
    const fields = comment.split(/[,:;]/).map(placeOf).filter(Boolean);
    return fields.some((_field, start) =>
        fields.some(
            (_end, end) => fields.slice(start, end + 1).join(" ") === place,
        ),
    );
}

/** Report whether a comment confirms every detail of a live label. */
function confirmsLiveLabel(label: string, comment: string): boolean {
    // A label can name the whole date or only its year.
    const confirmed = new Set([
        ...detailWords(comment),
        ...detailWords(datesToYears(comment)),
        ...versionWords(comment),
    ]);
    const facts = [
        ...versionWords(label),
        ...detailWords(label).filter((word) => /^\d+$/.test(word)),
    ];
    const place = placeOf(label);
    return (
        facts.includes("live") &&
        facts.every((fact) => confirmed.has(fact)) &&
        (place === "" || namesPlace(comment, place))
    );
}

/**
 * Report whether a comment says more than the usual words and the labels of the
 * wanted title. Such a comment can name another version, so it is a doubt.
 */
function namesUnknown(comment: string, wanted: string): boolean {
    const labels = [...wanted.matchAll(LABEL)].map(([label]) => label);
    const known = new Set(detailWords(labels.join(" ")));
    return detailWords(comment.replace(PLAIN_GUEST, "")).some(
        (word) =>
            !USUAL_WORDS.has(word) && !/^\d/.test(word) && !known.has(word),
    );
}

/**
 * Report whether a recording is the wanted song in the wanted version. Most
 * versions stand in the title. MusicBrainz names a live one in the comment.
 */
export function isWantedRecording(
    wanted: string,
    { title, disambiguation }: RecordingName,
): boolean {
    // Edition labels are ignored, but clean and explicit songs must not mix.
    const isClean =
        CLEAN_LABEL.test(title) ||
        /\b(?:clean|censored)\b/i.test(disambiguation);
    if (CLEAN_LABEL.test(wanted) !== isClean) return false;
    const { name, label } = splitVersion(wanted);
    const labelled = versionWords(label);
    // A live comment names places and dates, so look only for version words.
    const hasOtherVersion = labelled.includes("live")
        ? versionWords(disambiguation).some((word) => !labelled.includes(word))
        : namesUnknown(disambiguation, wanted);
    if (hasOtherVersion) return false;
    return (
        titleKey(title) === titleKey(wanted) ||
        (titleKey(title) === titleKey(name) &&
            confirmsLiveLabel(label, disambiguation))
    );
}
