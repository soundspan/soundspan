// Labels that providers add to the same recording. Every word must be one of
// these. Any other word can name a different recording, such as "take 2".
const EDITION_WORD =
    /^(?:re|master(?:ed)?|remaster(?:ed)?|super|deluxe|expanded|special|limited|collectors?|s|bonus|track|anniversary|explicit|clean|album|digital(?:ly)?|in|edition|version|\d{4}|\d+(?:st|nd|rd|th))$/;
const EDITION_NAME =
    /master|deluxe|explicit|clean|album version|(?:anniversary|expanded) (?:edition|version)|(?:special|limited|collectors?(?: s)?) edition|\d(?:st|nd|rd|th) anniversary|bonus track/;
// Words that name a different recording, even next to the name of a guest. After
// "feat. A," any other text counts as one more guest, because names and rare
// notes look alike. Providers give a version its own label, where every word
// counts.
const OTHER_VERSION =
    /\b(?:live|remix(?:ed)?|rmx|reworked|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged|re-?record(?:ed|ing)|alternat(?:e|ive)|take \d+|outtake|rehearsal|nightcore|dub|vocal|a[ -]?cap+ella|mash[ -]?up|mega-?mix|medley|re-?imagined|chopped|screwed|stripped[ -]down|bootleg|spee?d[ -]?up|censored|backing track|slowed|(?:radio|extended|single) version)\b/i;
// A part of a guest list that says this is no name: "DJ A Rework", "Flip by B".
const VERSION_NOTE =
    /\b(?:version|rework|re-?fix|flip|vip|cut|take)$|\S by \S/i;
// Such a word names a version only when it is the whole part.
const LONE_VERSION =
    /^(?:stripped|extended|radio|club|piano|orchestral|unmixed|reprise|mono|stereo|cover|lo-?fi|8-?bit|bass boosted)$/i;
const GUEST = /^(?:feat|ft|featuring)\b/i;
const PLAIN_GUEST = /\S (?:feat|ft|featuring)\b/i;
// Titles have single spaces when these patterns run, so none can run long.
const DASH = / [-–—] /;
const LABEL_START = / [-–—] |[([]/;
const LABELS = /([([][^()[\]]*[)\]]| [-–—] [^()[\]]*)/;
const FULL_DATE =
    /\b(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})|(\d{1,2})[-./](\d{1,2})[-./](\d{4}|\d{2}))\b/g;

/** What a song title says apart from guests and editions. */
export interface SongTitle {
    /** The title without any label. */
    name: string;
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

/** Drop guests whose name looks like a version: Little Mix, or a band Live. */
function withoutNames(guests: string): string {
    return guests
        .replace(/\blittle mix\b/gi, "")
        .replace(/^(?:feat|ft|featuring)\b\.? \S+/i, "");
}

// Only names. Any other sign can start a place or a date.
const PLAIN_NAMES = /^[\p{L}\p{M}'’.&+ -]+$/u;

/** Report whether a guest credit has only names, and no place or date. */
function isPlainCredit(credit: string): boolean {
    return PLAIN_NAMES.test(credit) && !/ (?:at|from|in) /i.test(credit);
}

/**
 * Split a label into its parts. "Remix feat. B" has two, unless more than names
 * follows: "Live feat. B, Wembley, 1992" also names the concert.
 */
function splitLabel(label: string): string[] {
    const start = label.search(/ (?:feat|ft|featuring)\b/i);
    const guest = start < 0 ? "" : label.slice(start);
    if (!isPlainCredit(guest)) return label.split(/[,;]/);
    return [...label.slice(0, start).split(/[,;]/), guest];
}

/**
 * Split a label at commas and drop its guests and editions. `isAfterVersion`
 * tells that the text in front of it names a version.
 */
function versionParts(
    label: string,
    isAfterVersion: boolean,
): { kept: string[]; dropped: string[] } {
    const kept: string[] = [];
    const dropped: string[] = [];
    let isAfterGuest = false;
    const parts = isEdition(label) ? [label] : splitLabel(label);
    for (const part of parts.map((text) => text.trim())) {
        const isGuest = GUEST.test(part);
        const hasVersion = isAfterVersion || kept.length > 0;
        isAfterGuest ||= isGuest;
        // A list of guests goes on until a part names a version.
        if (isAfterGuest && OTHER_VERSION.test(withoutNames(part))) {
            kept.push(part);
            // The place and the date of a concert can follow.
            isAfterGuest = false;
        } else if (isEdition(part)) dropped.push(part);
        // "feat. B Clean Version" has no mark between the guest and the label.
        else if (
            isAfterGuest &&
            /\bclean(?: version\b|$)/i.test(withoutNames(part))
        )
            dropped.push(part);
        else if (
            !isAfterGuest ||
            VERSION_NOTE.test(part) ||
            LONE_VERSION.test(part)
        ) {
            kept.push(part);
            isAfterGuest = false;
        }
        // "Live, feat. B, Wembley" goes on with the place, not with a guest.
        if (isGuest && hasVersion) {
            isAfterGuest = false;
            if (!isPlainCredit(part) && !kept.includes(part)) kept.push(part);
        }
    }
    return { kept, dropped };
}

/** Report whether a text ends inside a label that a dash opened. */
function endsInDashLabel(text: string): boolean {
    const lastOf = (marks: string[]) =>
        Math.max(...marks.map((mark) => text.lastIndexOf(mark)));
    return lastOf([" - ", " – ", " — "]) > lastOf(["(", ")", "[", "]"]);
}

const WITH_LABEL = /([([])with ([^()[\]]+)(?=[)\]])/gi;
// With one of these words, "(with A)" names an arrangement.
const ARRANGEMENT =
    /\b(?:strings|orchestras?|orchestral|philharmonic|symphony|ensemble|choir|chorus|band|section|piano|keys|organ|synths?|guitars?|ukulele|banjo|harp|violins?|cellos?|flute|horns?|brass|trumpet|sax(?:ophone)?|bass|drums|percussion|beats|reverb|echo|effects|rain|sounds?|backing|audience|vocals?|lyrics|intro|outro|dialogue|commentary|interview)\b/i;

/** Write "(with A)" as a guest credit, unless it names another recording. */
function creditWithGuest(title: string): string {
    return title.replace(WITH_LABEL, (label, bracket: string, text: string) => {
        const words = text.replace(/\blittle mix\b/gi, "");
        return ARRANGEMENT.test(words) || OTHER_VERSION.test(words)
            ? label
            : `${bracket}feat. ${text}`;
    });
}

/** Put a guest credit of the plain text into brackets, up to the next label. */
function bracketGuest(title: string): string {
    const found = title.search(PLAIN_GUEST);
    // A label is read as a whole: "Live feat. B at Wembley" names a concert.
    if (found < 0 || endsInDashLabel(title.slice(0, found + 1))) return title;
    const start = found + 2;
    const rest = title.slice(start);
    const end = rest.search(LABEL_START);
    const credit = end < 0 ? rest : rest.slice(0, end);
    // The credit already stands inside a label.
    if (/[)\]]/.test(credit)) return title;
    const labels = end < 0 ? "" : rest.slice(end);
    return `${title.slice(0, start)}(${credit.trim()})${labels}`;
}

function readLabels(title: string, hasVersion: boolean): SongTitle {
    const versions: string[] = [];
    let isClean = false;
    const readLabel = (label: string): string => {
        const kept: string[] = [];
        const dropped: string[] = [];
        for (const text of label.split(DASH)) {
            const part = versionParts(text, hasVersion || kept.length > 0);
            kept.push(...part.kept);
            dropped.push(...part.dropped);
        }
        versions.push(...kept);
        isClean ||= dropped.some((part) => /\bclean\b/i.test(part));
        return ` ${kept.join(" ")} `;
    };
    const spaced = title.trim().split(/\s+/).join(" ");
    const credited = bracketGuest(creditWithGuest(spaced));
    const [name, ...tails] = credited.split(LABELS);
    const plain = [name];
    const rest = tails.map((part) => {
        if (/^[([]/.test(part)) return readLabel(part.slice(1, -1));
        if (DASH.test(part.slice(0, 3))) return readLabel(part.slice(3));
        plain.push(part);
        return part;
    });
    return {
        name: plain.join("").split(/\s+/).join(" ").trim(),
        text: [name, ...rest].join("").trim(),
        versions,
        isClean,
    };
}

/**
 * Read a song title. Labels stand in brackets or after a dash. A guest credit
 * can also stand in the plain text. A version can stand in front of the guest or
 * behind, so a title with one is read again to keep the place of a concert.
 */
export function readSongTitle(title: string): SongTitle {
    const read = readLabels(title, false);
    return read.versions.length > 0 ? readLabels(title, true) : read;
}

/** Write full dates with fixed digits, or 1995-1-12 would read like 1995-11-2. */
export function withFixedDates(text: string): string {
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
    return readSongTitle(title).text || title;
}

function markClean(key: string, isClean: boolean): string {
    return isClean ? `${key}:clean` : key;
}

/**
 * Key that two editions of one title share. A clean version keeps its own: a
 * listener who picks it must not get the explicit song.
 */
export function songTitleKey(title: string): string {
    const { text, isClean } = readSongTitle(title);
    return markClean(foldText(text || title), isClean);
}

/** Key of the version that a title names. Empty for the plain song. */
export function songVersionKey(title: string): string {
    const { versions, isClean } = readSongTitle(title);
    const named = versions.join(" ").replace(/\bversion\b/gi, " ");
    return markClean(named.trim() && foldText(named), isClean);
}
