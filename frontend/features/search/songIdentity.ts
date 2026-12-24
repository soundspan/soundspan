/** The facts that decide whether two search rows are the same song. */
export interface SongFacts {
    title: string;
    artist: string;
    durationSec?: number | null;
    isrc?: string | null;
}

// Labels that providers add to the same recording.
const EDITION =
    /\b(?:re-?master(?:ed)?|deluxe|(?:anniversary|expanded) (?:edition|version)|album version)\b|^(?:explicit|clean)(?: version)?$/i;
// Words that name a different recording, even next to an edition label.
const OTHER_VERSION =
    /\b(?:live|remix|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged)\b/i;
const GUEST = /^(?:feat|ft|featuring)\b/i;
const SAME_LENGTH_SECONDS = 7;

function isEdition(text: string): boolean {
    return EDITION.test(text.trim()) && !OTHER_VERSION.test(text);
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

/** Fold case, Latin accents, spacing and punctuation. Letters of all scripts stay. */
export function foldText(value: string): string {
    const lower = value.toLowerCase().normalize("NFKD");
    const folded = lower
        .replace(/[\u0300-\u036f]/g, "")
        .normalize("NFC")
        .replace(/&/g, "and")
        .replace(/[^\p{L}\p{N}\p{M}]+/gu, "");
    // Titles such as "÷" have no letters, so compare them as written.
    return folded || lower.trim();
}

/** Key that two versions of one title share. */
export function songTitleKey(title: string): string {
    return foldText(withoutLabels(title));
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

/** Parts of a title after the song name, in brackets or behind a dash. */
function qualifiers(title: string): string[] {
    const inBrackets = [...title.matchAll(/[([]([^()[\]]*)[)\]]/g)].map(
        ([, inner]) => inner,
    );
    const dash = title.lastIndexOf(" - ");
    return dash > 0 ? [...inBrackets, title.slice(dash + 3)] : inBrackets;
}

/** Name the version of a song. Each remix or edit is a version of its own. */
function versionKey(title: string): string {
    const parts = qualifiers(title).filter((part) => OTHER_VERSION.test(part));
    const keys = parts.map((part) =>
        /\b(?:remix|mix|edit)\b/i.test(part)
            ? foldText(part)
            : (OTHER_VERSION.exec(part)?.[0].toLowerCase() ?? ""),
    );
    return [...new Set(keys)].sort().join();
}

/** Report whether two titles name the same version of a song. */
export function isSameVersion(first: string, second: string): boolean {
    return versionKey(first) === versionKey(second);
}

/** Report whether two credits share an artist. They can list different guests. */
export function sharesArtist(first: string, second: string): boolean {
    const [a, b] = [foldText(first), foldText(second)];
    return (
        a.includes(b) ||
        b.includes(a) ||
        firstArtist(first) === firstArtist(second)
    );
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
