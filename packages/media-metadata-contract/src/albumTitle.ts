// Every word of an edition label must be one of these.
const EDITION_WORD =
    /^(?:deluxe|super|expanded|re-?master(?:ed)?|anniversary|bonus|tracks?|explicit|clean|mono|stereo|edition|version|special|collector(?:['’]?s)?|limited|digital|standard|\d{4}|\d+(?:st|nd|rd|th))$/i;
// A label in brackets or after a dash.
const LABEL = /[([][^()[\]]*[)\]]| - [^()[\]]*/g;
const MAX_DEPTH = 3;
// A slash between digits belongs to a date.
const SEPARATOR = /([,;]|(?<!\d)\/|\/(?!\d)| [-&+] )/;

function isEdition(text: string): boolean {
    const words = text.trim().split(/\s+/);
    // A remaster has a year. Any other year can be the year of a concert.
    const years = words.filter((word) => /^\d{4}$/.test(word)).length;
    const maxYears = /re-?master/i.test(text) ? 1 : 0;
    return (
        years <= maxYears &&
        words.every((word) => EDITION_WORD.test(word)) &&
        words.some((word) => !/^\d/.test(word))
    );
}

/**
 * Drop the editions of a label: "Live, 2011 Remaster" is "Live". A year on its
 * own stays, because it can be the year of a concert.
 */
function versionsOf(label: string): string {
    const pieces = label.split(SEPARATOR);
    const parts = pieces.filter((_, at) => at % 2 === 0);
    let kept = "";
    parts.forEach((part, at) => {
        if (isEdition(part)) return;
        kept += kept ? pieces[at * 2 - 1] + part : part;
    });
    return kept.trim();
}

function dropEditions(title: string): string {
    return title.replace(LABEL, (label) => {
        const isDash = label.startsWith(" - ");
        const versions = versionsOf(
            isDash ? label.slice(3) : label.slice(1, -1),
        );
        if (!versions) return " ";
        return isDash ? ` - ${versions}` : `(${versions})`;
    });
}

/**
 * Drop every edition label of an album title. Labels that name another album,
 * such as "Live", stay. The title stays when nothing else is left.
 */
export function withoutAlbumEditions(title: string): string {
    let name = title.replace(/\s[–—]\s/g, " - ");
    // A label can stand inside another one, so work from the inside out.
    for (let depth = 0; depth < MAX_DEPTH; depth += 1)
        name = dropEditions(name);
    return name.split(/\s+/).join(" ").trim() || title;
}
