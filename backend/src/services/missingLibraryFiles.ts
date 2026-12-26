/** Confirms that files a library scan did not see are really gone. */
import { processBatched } from "../utils/async";
import { lookUpLibraryFile } from "./libraryFile";

const LOOKUP_BATCH_SIZE = 16;

async function isGone(musicPath: string, filePath: string): Promise<boolean> {
    try {
        const { kind } = await lookUpLibraryFile(musicPath, filePath);
        return kind !== "file";
    } catch {
        // A file that cannot be checked, for example on a share that stopped
        // answering, is not proof that the file is gone.
        return false;
    }
}

/**
 * Keep the tracks whose file is gone. A scan lists the folder before it reads
 * the database, so a file that another process adds in between has a track but
 * is not in the list.
 */
export async function keepMissingFiles<T extends { filePath: string }>(
    musicPath: string,
    tracks: T[],
): Promise<T[]> {
    return processBatched(tracks, LOOKUP_BATCH_SIZE, async (batch) => {
        const gone = await Promise.all(
            batch.map((track) => isGone(musicPath, track.filePath)),
        );
        return batch.filter((_track, index) => gone[index]);
    });
}
