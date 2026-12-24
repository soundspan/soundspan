import {
    foldText,
    readSongTitle,
    songVersionKey,
} from "@soundspan/media-metadata-contract";

// Request text has no limit of its own, and the title patterns need one. No
// real title is this long.
const MAX_TITLE_LENGTH = 1024;

/** Two song titles, ready for a similarity score. */
export interface ComparedTitles {
    wanted: string;
    found: string;
    /** The titles with their versions, but without guests and editions. */
    wantedText: string;
    foundText: string;
    /** Both titles name the same version of the same song. */
    isSame: boolean;
    /** The titles name different versions, such as a live and a studio one. */
    isOtherVersion: boolean;
}

/**
 * Prepare two titles for scoring. Guests and editions never count, so a
 * remaster is as good as the plain song. Versions count in the texts when the
 * wanted title names one, because two remixes differ only in that name.
 */
export function compareTitles(
    wantedTitle: string,
    foundTitle: string,
): ComparedTitles {
    const [wanted, found] = [wantedTitle, foundTitle].map((title) =>
        title.slice(0, MAX_TITLE_LENGTH),
    );
    const want = readSongTitle(wanted);
    const other = readSongTitle(found);
    const isSameText = foldText(want.text) === foldText(other.text);
    const usesText = want.versions.length > 0 || isSameText;
    return {
        wanted: (usesText ? want.text : want.name) || wanted,
        found: (usesText ? other.text : other.name) || found,
        wantedText: want.text || wanted,
        foundText: other.text || found,
        isSame: isSameText && want.isClean === other.isClean,
        isOtherVersion:
            want.isClean !== other.isClean ||
            (!isSameText && songVersionKey(wanted) !== songVersionKey(found)),
    };
}
