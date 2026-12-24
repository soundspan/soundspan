/** The facts that decide whether two search rows are the same song. */
export interface SongFacts {
    title: string;
    artist: string;
    durationSec?: number | null;
    isrc?: string | null;
}

// Labels that providers add to the same recording. Every word must be one of
// these. Any other word can name a different recording, such as "take 2".
const EDITION_WORD =
    /^(?:re|master(?:ed)?|remaster(?:ed)?|deluxe|expanded|anniversary|explicit|clean|album|digital|edition|version|\d{4}|\d+(?:st|nd|rd|th))$/;
const EDITION_NAME =
    /master|deluxe|explicit|clean|album version|(?:anniversary|expanded) (?:edition|version)/;
// Words that name a different recording, even next to an edition label.
const OTHER_VERSION =
    /\b(?:live|remix|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged|re-?record(?:ed|ing)|alternat(?:e|ive)|outtake|rehearsal|nightcore|sped[ -]up|slowed)\b/i;
// "Clean" in any label of a title, but not as the name of a guest.
const CLEAN =
    /(?:[([,]|\s-\s).*?(?<!(?:\bfeat|\bft|\bfeaturing|\bwith|\band|&|\bx)\.?\s+)\bclean\b(?!\s+bandit)/i;
const GUEST = /^(?:feat|ft|featuring)\b/i;
const SAME_LENGTH_SECONDS = 7;

function isEdition(text: string): boolean {
    const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return (
        words.every((word) => EDITION_WORD.test(word)) &&
        EDITION_NAME.test(words.join(" "))
    );
}

function isGuestCredit(text: string): boolean {
    return GUEST.test(text.trim()) && !OTHER_VERSION.test(text);
}

function isLabel(text: string): boolean {
    return isGuestCredit(text) || isEdition(text);
}

/** Cut a guest credit without brackets, up to the next separate part. */
function withoutGuest(title: string): string {
    const words = title.split(" ");
    const guest = words.findIndex(
        (word, index) =>
            index > 0 && /^(?:feat|ft)\.?$|^featuring$/i.test(word),
    );
    if (guest < 0) return title;
    const credit = words.slice(guest).join(" ");
    const nextPart = credit.search(/ - |[([]/);
    const names = nextPart < 0 ? credit : credit.slice(0, nextPart);
    if (OTHER_VERSION.test(names)) return title;
    const rest = nextPart < 0 ? "" : credit.slice(nextPart);
    return `${words.slice(0, guest).join(" ")} ${rest}`;
}

/** Drop guest credits and edition labels. Keep the title when nothing is left. */
function withoutLabels(title: string): string {
    const plain = title.replace(/[([]([^()[\]]*)[)\]]/g, (segment, inner) =>
        isLabel(inner) ? " " : segment,
    );
    const own = withoutGuest(plain);
    const dash = own.lastIndexOf(" - ");
    const base =
        dash > 0 && isEdition(own.slice(dash + 3)) ? own.slice(0, dash) : own;
    return base.trim() || title;
}

// A full date with the year first or last, such as 1995-02-18 or 2/18/1995.
const FULL_DATE =
    /\b(?:(\d{4})[-./](\d{1,2})[-./](\d{1,2})|(\d{1,2})[-./](\d{1,2})[-./](\d{4}))\b/g;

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

/**
 * Key that two editions of one title share. A clean version keeps its own: a
 * listener who picks it must not get the explicit song.
 */
export function songTitleKey(title: string): string {
    const key = foldText(withoutLabels(title));
    return CLEAN.test(title) ? `${key}:clean` : key;
}

function firstArtist(artist: string): string {
    return foldText(withoutLabels(artist).split(/, | & | and | x /i)[0] ?? "");
}

function lengthGap(a: SongFacts, b: SongFacts): number | null {
    return a.durationSec && b.durationSec
        ? Math.abs(a.durationSec - b.durationSec)
        : null;
}

function isSameArtist(a: SongFacts, b: SongFacts): boolean {
    const [first, second] = [a.artist, b.artist].map((artist) =>
        foldText(withoutLabels(artist)),
    );
    if (first === second) return true;
    // Providers differ in whether they list every artist of a song. Accept the
    // first name alone only when the lengths agree too.
    return (
        lengthGap(a, b) !== null &&
        (first === firstArtist(b.artist) || second === firstArtist(a.artist))
    );
}

/** Add a separate version label to a title, unless the title already has it. */
export function qualifiedTitle(title: string, version?: string): string {
    if (!version) return title;
    const isNamed = ["(", "[", "- "].some((start) =>
        title.toLowerCase().includes(start + version.toLowerCase()),
    );
    return isNamed ? title : `${title} (${version})`;
}

/** Report whether two rows name one recording. Live versions stay separate. */
export function isSameSong(a: SongFacts, b: SongFacts): boolean {
    if (a.isrc && a.isrc === b.isrc) return true;
    if (songTitleKey(a.title) !== songTitleKey(b.title)) return false;
    return (lengthGap(a, b) ?? 0) <= SAME_LENGTH_SECONDS && isSameArtist(a, b);
}

/** Find same songs in a growing list without comparing every pair. */
export class SongIndex<Row> {
    private readonly byTitle = new Map<string, Row[]>();
    private readonly byIsrc = new Map<string, Row>();

    /** Facts are read again on each comparison, so a row may gain them later. */
    constructor(private readonly factsOf: (row: Row) => SongFacts) {}

    add(row: Row): void {
        const { title, isrc } = this.factsOf(row);
        const key = songTitleKey(title);
        const sameTitle = this.byTitle.get(key);
        if (sameTitle) sameTitle.push(row);
        else this.byTitle.set(key, [row]);
        if (isrc) this.byIsrc.set(isrc, row);
    }

    /** Note an ISRC that a listed row gained. */
    learn(row: Row): void {
        const { isrc } = this.factsOf(row);
        if (isrc && !this.byIsrc.has(isrc)) this.byIsrc.set(isrc, row);
    }

    find(song: SongFacts): Row | undefined {
        const exact = song.isrc ? this.byIsrc.get(song.isrc) : undefined;
        return (
            exact ??
            this.byTitle
                .get(songTitleKey(song.title))
                ?.find((row) => isSameSong(this.factsOf(row), song))
        );
    }
}
