import {
    foldText,
    songTitleKey,
    withoutTitleLabels,
} from "@soundspan/media-metadata-contract";

/** The facts that decide whether two search rows are the same song. */
export interface SongFacts {
    title: string;
    artist: string;
    durationSec?: number | null;
    isrc?: string | null;
}

const SAME_LENGTH_SECONDS = 7;

function firstArtist(artist: string): string {
    return foldText(
        withoutTitleLabels(artist).split(/, | & | and | x /i)[0] ?? "",
    );
}

function lengthGap(a: SongFacts, b: SongFacts): number | null {
    return a.durationSec && b.durationSec
        ? Math.abs(a.durationSec - b.durationSec)
        : null;
}

function isSameArtist(a: SongFacts, b: SongFacts): boolean {
    const [first, second] = [a.artist, b.artist].map((artist) =>
        foldText(withoutTitleLabels(artist)),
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
