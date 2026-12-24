// Labels that providers add to the same recording. Every word must be one of
// these. Any other word can name a different recording, such as "take 2".
const EDITION_WORD =
    /^(?:re|master(?:ed)?|remaster(?:ed)?|deluxe|expanded|anniversary|explicit|clean|album|digital|edition|version|\d{4}|\d+(?:st|nd|rd|th))$/;
const EDITION_NAME =
    /master|deluxe|explicit|clean|album version|(?:anniversary|expanded) (?:edition|version)/;
// Words that name a different recording, even next to the name of a guest.
const OTHER_VERSION =
    /\b(?:live|remix|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged|re-?record(?:ed|ing)|alternat(?:e|ive)|take \d+|outtake|rehearsal|nightcore|sped[ -]up|slowed|(?:radio|extended|single) version)\b/i;
const GUEST = /^(?:feat|ft|featuring)\b/i;
const PLAIN_GUEST =
    /(\S)\s+((?:(?:feat|ft)\b\.?|featuring\b)[^()[\]]*?)(?=\s+[-–—]\s|\s*[([]|$)/i;
const DASH = /\s+[-–—]\s+/;
const FULL_DATE =
    /\b(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})|(\d{1,2})[-./](\d{1,2})[-./](\d{4}))\b/g;

/** What a song title says apart from guests and editions. */
interface ReadTitle {
    /** The title without guest credits and edition labels. */
    text: string;
    /** The labels that can name another recording, such as "live" or "take 2". */
    versions: string[];
    isClean: boolean;
}

function isEdition(label: string): boolean {
    const words = label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return (
        words.every((word) => EDITION_WORD.test(word)) &&
        EDITION_NAME.test(words.join(" "))
    );
}

/** Split a label at commas and drop its guests and editions. */
function versionParts(label: string): { kept: string[]; dropped: string[] } {
    const kept: string[] = [];
    const dropped: string[] = [];
    let isAfterGuest = false;
    for (const part of isEdition(label) ? [label] : label.split(/[,;]/)) {
        const isGuest = GUEST.test(part.trim());
        isAfterGuest ||= isGuest;
        // A list of guests goes on until a part names a version.
        if (isAfterGuest && OTHER_VERSION.test(part)) kept.push(part);
        else if (isEdition(part)) dropped.push(part);
        else if (!isAfterGuest) kept.push(part);
    }
    return { kept, dropped };
}

/**
 * Read a song title. Labels stand in brackets or after a dash. A guest credit
 * can also stand in the plain text.
 */
function readTitle(title: string): ReadTitle {
    const versions: string[] = [];
    let isClean = false;
    const readLabel = (label: string): string => {
        const parts = label.split(DASH).map(versionParts);
        const kept = parts.flatMap((part) => part.kept);
        const dropped = parts.flatMap((part) => part.dropped);
        versions.push(...kept);
        isClean ||= dropped.some((part) => /\bclean\b/i.test(part));
        return ` ${kept.join(" ")} `;
    };
    const [name, ...tails] = title
        .replace(PLAIN_GUEST, "$1 ($2)")
        .split(/((?:[([][^()[\]]*[)\]])|\s+[-–—]\s+[^()[\]]*)/);
    const rest = tails.map((part) => {
        const label = part.match(/^[([](.*)[)\]]$/s)?.[1];
        if (label !== undefined) return readLabel(label);
        return /^\s+[-–—]\s/.test(part)
            ? readLabel(part.replace(/^\s+[-–—]\s+/, ""))
            : part;
    });
    return { text: [name, ...rest].join("").trim(), versions, isClean };
}

/** Write full dates with fixed digits, or 1995-1-12 would read like 1995-11-2. */
function withFixedDates(text: string): string {
    return text.replace(FULL_DATE, (_date, ...parts: (string | undefined)[]) =>
        parts
            .slice(0, 6)
            .map((part) => part?.padStart(2, "0") ?? "")
            .join(""),
    );
}

/** Fold case, Latin accents, spacing and punctuation. Letters of all scripts stay. */
export function foldText(value: string): string {
    const lower = withFixedDates(value).toLowerCase().normalize("NFKD");
    const folded = lower
        .replace(/[\u0300-\u036f]/g, "")
        .normalize("NFC")
        .replace(/&/g, "and")
        .replace(/[^\p{L}\p{N}\p{M}]+/gu, "");
    // Titles such as "÷" have no letters, so compare them as written.
    return folded || lower.trim();
}

/** Drop guest credits and edition labels. Keep the title when nothing is left. */
export function withoutTitleLabels(title: string): string {
    return readTitle(title).text || title;
}

function markClean(key: string, isClean: boolean): string {
    return isClean ? `${key}:clean` : key;
}

/**
 * Key that two editions of one title share. A clean version keeps its own: a
 * listener who picks it must not get the explicit song.
 */
export function songTitleKey(title: string): string {
    const { text, isClean } = readTitle(title);
    return markClean(foldText(text || title), isClean);
}

/** Key of the version that a title names. Empty for the plain song. */
export function songVersionKey(title: string): string {
    const { versions, isClean } = readTitle(title);
    const named = versions.join(" ").replace(/\bversion\b/gi, " ");
    return markClean(named.trim() && foldText(named), isClean);
}
