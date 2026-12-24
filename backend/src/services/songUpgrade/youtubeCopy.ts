import { type LibraryFile, lookUpLibraryFile } from "../libraryFile";
import type { SongUpgradeTarget } from "../songDownload/songUpgradeTarget";
import {
    type ExpectedRecording,
    holdsRecording,
    readSongAudio,
    youtubeIdentity,
} from "./songAudio";

/** A file that soundspan downloaded from YouTube Music. */
export interface YoutubeCopy {
    file: LibraryFile;
    identity: string;
    formatLabel: string;
}

/**
 * Find the YouTube copy of a recording at a path. Null when the path is empty,
 * a link, or a file that does not itself prove its origin and recording. An
 * unreadable file also counts as a stranger's file.
 */
export async function findYoutubeCopy(
    musicPath: string,
    relativePath: string,
    recording: ExpectedRecording,
    options: { allowHiddenFolder?: boolean } = {},
): Promise<YoutubeCopy | null> {
    const lookup = await lookUpLibraryFile(musicPath, relativePath, options);
    if (lookup.kind !== "file") return null;
    const audio = await readSongAudio(lookup.file).catch(() => null);
    const identity = audio && youtubeIdentity(audio);
    return identity && holdsRecording(audio, recording)
        ? { file: lookup.file, identity, formatLabel: audio.formatLabel }
        : null;
}

/** Find exactly the file that an upgrade was decided for, under any name. */
export async function findTargetCopy(
    musicPath: string,
    relativePath: string,
    target: SongUpgradeTarget,
): Promise<YoutubeCopy | null> {
    // The file can also be in soundspan's own hidden folder.
    const copy = await findYoutubeCopy(musicPath, relativePath, target, {
        allowHiddenFolder: true,
    });
    return copy?.identity === target.replacesIdentity ? copy : null;
}
