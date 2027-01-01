/** Read what a song file itself says about its origin and quality. */
import { type IAudioMetadata, parseFile } from "music-metadata";
import { deriveAudioFormatLabel } from "../audioFormatLabel";
import type { LibraryFile } from "../libraryFile";
import { isSameName } from "../songDownload/songNames";
import { artistNames } from "../../utils/artistNormalization";

// Tag ids that ffmpeg and the sidecars use for a comment or description in MP3,
// M4A, Opus and FLAC files.
const IDENTITY_TAGS = new Set([
    "comm",
    "comment",
    "description",
    "txxx:comment",
    "txxx:description",
    "desc",
    "©des",
    "©cmt",
]);
const MAX_DURATION_DIFFERENCE_SECONDS = 3;
const IDENTITY = /^(ytmusic|tidal):([A-Za-z0-9_-]+)$/;

function tagText(value: unknown): unknown {
    return typeof value === "object" && value !== null && "text" in value
        ? value.text
        : value;
}

/** Collect every provider identity that the file's own tags carry. */
export function readSongIdentities(
    native: IAudioMetadata["native"],
): ReadonlySet<string> {
    const identities = new Set<string>();
    for (const tag of Object.values(native).flat()) {
        if (!IDENTITY_TAGS.has(tag.id.toLowerCase())) continue;
        const text = tagText(tag.value);
        for (const value of Array.isArray(text) ? text : [text])
            if (typeof value === "string" && IDENTITY.test(value))
                identities.add(value);
    }
    return identities;
}

/** Facts about one audio file, read from the file and never from the database. */
export interface SongAudio {
    title: string | null;
    /** Track artists. The album artist only when no track artist is tagged. */
    artists: string[];
    album: string | null;
    /** Seconds. */
    duration: number;
    /** Undefined when the parser cannot tell. */
    lossless: boolean | undefined;
    formatLabel: string;
    identities: ReadonlySet<string>;
}

function readArtists(common: IAudioMetadata["common"]): string[] {
    const named = (names: Array<string | undefined>) =>
        names.filter((name): name is string => Boolean(name?.trim()));
    const artists = named([common.artist, ...(common.artists ?? [])]);
    // On a soundtrack the album artist did not perform every song.
    return artists.length > 0 ? artists : named([common.albumArtist]);
}

/** Parse one library file. */
export async function readSongAudio(
    file: Pick<LibraryFile, "absolutePath" | "relativePath">,
): Promise<SongAudio> {
    const { common, format, native } = await parseFile(file.absolutePath, {
        duration: true,
        skipCovers: true,
    });
    return {
        title: common.title ?? null,
        artists: readArtists(common),
        album: common.album ?? null,
        duration: format.duration ?? 0,
        lossless: format.lossless,
        formatLabel: deriveAudioFormatLabel(format, file.relativePath),
        identities: readSongIdentities(native),
    };
}

/** Read the identity of a lossy file that carries a YouTube one and no other. */
export function youtubeIdentity(audio: SongAudio): string | null {
    const [identity, ...others] = audio.identities;
    return audio.lossless === false &&
        others.length === 0 &&
        identity?.startsWith("ytmusic:")
        ? identity
        : null;
}

/** The recording that a file must hold, by the file's own tags and length. */
export interface ExpectedRecording {
    recordingTitle: string;
    recordingArtist: string;
    recordingAlbum: string;
    /** Seconds. */
    recordingDuration: number;
}

/** Compare the file's own tags and length with the expected recording. */
export function holdsRecording(
    audio: SongAudio,
    expected: ExpectedRecording,
): boolean {
    return (
        audio.title !== null &&
        audio.album !== null &&
        isSameName(audio.title, expected.recordingTitle) &&
        isSameName(audio.album, expected.recordingAlbum) &&
        audio.artists
            .flatMap(artistNames)
            .some((artist) => isSameName(artist, expected.recordingArtist)) &&
        Math.abs(audio.duration - expected.recordingDuration) <=
            MAX_DURATION_DIFFERENCE_SECONDS
    );
}
