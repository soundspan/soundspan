import { type LibraryFile, lookUpLibraryFile } from "../libraryFile";
import { isYoutubeCopy, readSongAudio } from "./songAudio";

/**
 * Find the YouTube copy at a library path. Null when the path is empty, a link
 * or a file that soundspan did not download from YouTube Music. An unreadable
 * file also counts as a stranger's file.
 */
export async function findYoutubeCopy(
    musicPath: string,
    relativePath: string,
): Promise<LibraryFile | null> {
    const lookup = await lookUpLibraryFile(musicPath, relativePath);
    if (lookup.kind !== "file") return null;
    try {
        return isYoutubeCopy(await readSongAudio(lookup.file))
            ? lookup.file
            : null;
    } catch {
        return null;
    }
}
