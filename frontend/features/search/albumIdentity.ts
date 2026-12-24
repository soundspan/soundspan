import { foldText } from "@soundspan/media-metadata-contract";

const EDITION_WORD =
    /^(?:deluxe|super|expanded|remaster|remastered|anniversary|bonus|tracks?|explicit|clean|mono|stereo|edition|version|special|collector(?:['’]?s)?|limited|digital|standard|\d{4}|\d+(?:st|nd|rd|th))$/i;
const MAX_LABELS = 3;

function isEditionLabel(label: string): boolean {
    // "Deluxe Edition, 2011 Remaster" names two editions.
    const words = label.split(/[\s,;/]+/).filter(Boolean);
    return (
        words.every((word) => EDITION_WORD.test(word)) &&
        words.some((word) => !/^\d/.test(word))
    );
}

// A label in brackets or after a dash.
const LABEL = /[([][^()[\]]*[)\]]| - [^()[\]]*/g;

/** Drop the editions of a mixed label: "(Live, 2011 Remaster)" is "(Live)". */
function keepVersions(label: string): string {
    const isDash = label.startsWith(" - ");
    const parts = (isDash ? label.slice(3) : label.slice(1, -1)).split(
        /[,;]| [-/] /,
    );
    const kept = parts.filter((part) => !isEditionLabel(part));
    if (kept.length === parts.length) return label;
    // Without a version, the editions become one label that can be dropped.
    const inner = kept.length > 0 ? kept.join(", ") : parts.join(" ");
    return isDash ? ` - ${inner}` : `(${inner})`;
}

/** Split a title into its name and the last label in brackets or after a dash. */
function splitLabel(title: string): [string, string] | null {
    const close = title.at(-1);
    const open = close === ")" ? "(" : close === "]" ? "[" : null;
    if (open) {
        const start = title.lastIndexOf(open);
        return start > 0
            ? [title.slice(0, start), title.slice(start + 1, -1)]
            : null;
    }
    const dash = title.lastIndexOf(" - ");
    return dash > 0 ? [title.slice(0, dash), title.slice(dash + 3)] : null;
}

/** Name one release. A single and an album can share a title. */
export function releaseKey(release: {
    title: string;
    artist: string;
    kind: string | null;
}): string {
    return `${albumKey(release)}:${release.kind === "single" ? "single" : ""}`;
}

/**
 * Name an album so that its editions and its copies in other catalogs agree.
 * The server ignores the same labels when it matches an album to MusicBrainz.
 */
function albumKey(album: { title: string; artist: string }): string {
    // Long dashes separate a label just as a hyphen does.
    const plain = album.title.trim().replace(/\s[–—]\s/g, " - ");
    let name = plain.replace(LABEL, keepVersions);
    for (let count = 0; count < MAX_LABELS; count += 1) {
        const parts = splitLabel(name);
        if (!parts || !isEditionLabel(parts[1])) break;
        name = parts[0].trim();
    }
    return `${foldText(album.artist)}:${foldText(name)}`;
}
