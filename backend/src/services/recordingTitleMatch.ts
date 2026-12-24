import { normalizeForExactKey } from "../utils/artistNormalization";
import { stripNarrowEdition } from "./remoteAlbumMbidMatch";

/** The MusicBrainz recording fields that name a version. */
export interface RecordingName {
    title: string;
    /** The comment that tells recordings of one title apart. */
    disambiguation: string;
}

// Words that name a different recording of a song.
const VERSION_WORDS =
    /\b(?:live|remix|mix|edit|acoustic|demo|instrumental|karaoke|session|unplugged)\b/gi;
const GUEST_CREDIT = /\s*[([](?:feat|ft|featuring)\b[^()[\]]*[)\]]/gi;
const LIVE_LABEL = /\s*[([][^()[\]]*\blive\b[^()[\]]*[)\]]|\s-\s+live\b.*$/i;

function versionWords(text: string): string[] {
    return (text.match(VERSION_WORDS) ?? []).map((word) => word.toLowerCase());
}

function titleKey(title: string): string {
    const plain = stripNarrowEdition(title.replace(GUEST_CREDIT, ""));
    // Titles such as "÷" have no letters, so compare them as written.
    return normalizeForExactKey(plain) || title.trim();
}

/**
 * Report whether a recording is the wanted song in the wanted version. Most
 * versions stand in the title. MusicBrainz names a live one in the comment.
 */
export function isWantedRecording(
    wanted: string,
    { title, disambiguation }: RecordingName,
): boolean {
    const named = versionWords(wanted);
    const commented = versionWords(disambiguation);
    if (titleKey(title) === titleKey(wanted)) {
        return commented.every((word) => named.includes(word));
    }
    return (
        LIVE_LABEL.test(wanted) &&
        commented.includes("live") &&
        titleKey(title) === titleKey(wanted.replace(LIVE_LABEL, ""))
    );
}
