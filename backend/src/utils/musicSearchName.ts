import { normalizeFullwidth, normalizeQuotes } from "./stringNormalization";

// Every pattern runs on text with single spaces, so none of them backtracks.
const VERSION_SUFFIX =
    / ?- ?(\d{4} )?(deluxe|remastered|remaster|edition|version|expanded|bonus|explicit|clean|single|radio edit|remix|acoustic|live|mono|stereo)( \d{4})? ?(edition|version|mix)?/gi;
const YEAR_SUFFIX = / ?- ?\d{4}$/;

function withSingleSpaces(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

/** Put a space in place of each bracket and its content, up to the first close. */
function withoutBrackets(text: string, open: string, close: string): string {
    let kept = "";
    let from = 0;
    for (;;) {
        const start = text.indexOf(open, from);
        const end = start < 0 ? -1 : text.indexOf(close, start);
        if (end < 0) return kept + text.slice(from);
        kept += `${text.slice(from, start)} `;
        from = end + 1;
    }
}

/**
 * Reduce an album, song or artist name to what a search needs. Brackets,
 * labels such as "- 2011 Remaster" and a year at the end are left out.
 */
export function normalizeForSearch(name: string): string {
    const plain = normalizeFullwidth(normalizeQuotes(name));
    const unbracketed = withSingleSpaces(
        withoutBrackets(withoutBrackets(plain, "(", ")"), "[", "]"),
    );
    const unlabeled = withSingleSpaces(
        unbracketed.replace(VERSION_SUFFIX, " "),
    );
    return withSingleSpaces(unlabeled.replace(YEAR_SUFFIX, " "));
}
