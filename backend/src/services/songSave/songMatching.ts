/** Pure rules that decide whether the library already has a song. */
import {
    extractPrimaryArtist,
    normalizeForExactKey,
    VARIOUS_ARTISTS_CANONICAL,
} from "../../utils/artistNormalization";
import { stripDelimitedSegments } from "../../utils/stripDelimitedSegments";
import {
    buildTrackMatchIndex,
    type LocalTrackCandidate,
    matchTrackAgainstIndex,
    normalizeString,
    stripTrackSuffix,
} from "../../utils/trackMatching";
import { isSameName } from "../songDownload/songNames";

const CONFIDENT_MATCH = 85;
const SAME_RECORDING_SECONDS = 3;
const MAX_ARTIST_NAMES = 10;
const MAX_NAME_LENGTH = 300;
const FEATURE_WORDS = ["feat.", "feat ", "ft.", "ft ", "featuring "];
const ARTIST_SEPARATORS = [", ", " & ", " x ", " feat. ", " ft. ", " and "];

/** A provider song as it is compared to the library. */
export interface SongIdentity {
    title: string;
    artist: string;
    album: string | null;
    /** Seconds. */
    duration: number | null;
}

/** One library track that could be the same song. */
export interface LibrarySong extends LocalTrackCandidate {
    albumTitle: string;
    artistName: string;
    filePath: string;
}

function startsWithFeature(segment: string): boolean {
    const text = `${segment.trim().toLowerCase()} `;
    return FEATURE_WORDS.some((word) => text.startsWith(word));
}

/** Drop guest credits, which providers and tags write in different places. */
function withoutFeature(title: string): string {
    const round = stripDelimitedSegments(title, "(", ")", startsWithFeature);
    const square = stripDelimitedSegments(round, "[", "]", startsWithFeature);
    const lower = square.toLowerCase();
    const cut = FEATURE_WORDS.map((word) => lower.indexOf(` ${word}`)).filter(
        (index) => index > 0,
    );
    return (cut.length ? square.slice(0, Math.min(...cut)) : square).trim();
}

/** Every name under which the library can file the song's artist. */
export function artistNames(artist: string): string[] {
    const full = artist.slice(0, MAX_NAME_LENGTH);
    const parts = ARTIST_SEPARATORS.flatMap((separator) =>
        full.split(separator),
    );
    return [...new Set([full, extractPrimaryArtist(full), ...parts])]
        .map((name) => name.trim())
        .filter(Boolean)
        .slice(0, MAX_ARTIST_NAMES);
}

/** The song title as written, and without guest credits. */
export function titleNames(title: string): string[] {
    const full = title.slice(0, MAX_NAME_LENGTH);
    return [...new Set([full, withoutFeature(full), stripTrackSuffix(full)])]
        .map((name) => name.trim())
        .filter(Boolean);
}

/** The shared matcher drops non-Latin letters, so it needs Latin on both sides. */
function hasLatinNames(artist: string, title: string): boolean {
    return normalizeString(artist) !== "" && normalizeString(title) !== "";
}

function matchByIndex(
    song: SongIdentity,
    library: readonly LibrarySong[],
): string | null {
    const index = buildTrackMatchIndex(
        library
            .flatMap((track) =>
                titleNames(track.title).map((title) => ({ ...track, title })),
            )
            .filter((track) => hasLatinNames(track.artistName, track.title)),
    );
    for (const artist of artistNames(song.artist)) {
        for (const title of titleNames(song.title)) {
            if (!hasLatinNames(artist, title)) continue;
            const match = matchTrackAgainstIndex(
                { artist, title, album: song.album ?? undefined },
                index,
            );
            if (match && match.matchConfidence >= CONFIDENT_MATCH)
                return match.trackId;
        }
    }
    return null;
}

function nameKeys(names: readonly string[]): Set<string> {
    return new Set(names.map(normalizeForExactKey).filter(Boolean));
}

function matchesInAnyScript(
    songArtists: ReadonlySet<string>,
    songTitles: ReadonlySet<string>,
    song: SongIdentity,
    track: LibrarySong,
): boolean {
    if (![...nameKeys(titleNames(track.title))].some((k) => songTitles.has(k)))
        return false;
    if (songArtists.has(normalizeForExactKey(track.artistName))) return true;
    // A compilation hides the song's artist, so its length has to agree.
    return (
        track.artistName === VARIOUS_ARTISTS_CANONICAL &&
        isSimilarLength(song.duration, track.duration)
    );
}

function isSimilarLength(first: number | null, second: number): boolean {
    return (
        first !== null &&
        first > 0 &&
        second > 0 &&
        Math.abs(first - second) <= SAME_RECORDING_SECONDS
    );
}

/**
 * Find the library tracks that are confidently the same song, whatever their
 * album or quality. Reports at most one track per matcher pass, which is enough
 * to tell none, exactly one and several apart.
 */
export function matchLibrarySongs(
    song: SongIdentity,
    library: readonly LibrarySong[],
): Set<string> {
    const artists = nameKeys(artistNames(song.artist));
    const titles = nameKeys(titleNames(song.title));
    const matches = new Set(
        library
            .filter((track) => matchesInAnyScript(artists, titles, song, track))
            .map((track) => track.id),
    );
    const first = matchByIndex(song, library);
    if (!first) return matches;
    matches.add(first);
    const second = matchByIndex(
        song,
        library.filter((track) => track.id !== first),
    );
    return second ? matches.add(second) : matches;
}

/** Strict equality for a replacement: full names, same album, same length. */
export function isSameRecording(
    song: SongIdentity,
    track: LibrarySong,
): boolean {
    return (
        song.album !== null &&
        isSameName(song.artist, track.artistName) &&
        isSameName(song.title, track.title) &&
        isSameName(song.album, track.albumTitle) &&
        isSimilarLength(song.duration, track.duration)
    );
}
