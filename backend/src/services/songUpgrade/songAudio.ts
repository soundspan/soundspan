/** Read what a song file itself says about its origin and quality. */
import { type IAudioMetadata, parseFile } from "music-metadata";
import { deriveAudioFormatLabel } from "../audioFormatLabel";
import type { LibraryFile } from "../libraryFile";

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
    /** Seconds. */
    duration: number;
    /** Undefined when the parser cannot tell. */
    lossless: boolean | undefined;
    formatLabel: string;
    identities: ReadonlySet<string>;
}

/** Parse one library file. */
export async function readSongAudio(file: LibraryFile): Promise<SongAudio> {
    const { common, format, native } = await parseFile(file.absolutePath, {
        duration: true,
        skipCovers: true,
    });
    return {
        title: common.title ?? null,
        duration: format.duration ?? 0,
        lossless: format.lossless,
        formatLabel: deriveAudioFormatLabel(format, file.relativePath),
        identities: readSongIdentities(native),
    };
}

/** A lossy file that carries one YouTube Music identity and no other. */
export function isYoutubeCopy(audio: SongAudio): boolean {
    const [identity, ...others] = audio.identities;
    return (
        audio.lossless === false &&
        others.length === 0 &&
        identity !== undefined &&
        identity.startsWith("ytmusic:")
    );
}
