import { prisma } from "../../utils/db";
import type { LibraryFile } from "../libraryFile";
import {
    applyTrackReplacement,
    removeReplacementCacheFiles,
} from "../trackReplacement";

/**
 * `repointed`: the track now uses the new file. `changed`: the track no longer
 * uses the old file. `occupied`: another track already uses the new file.
 */
export type RepointOutcome = "repointed" | "changed" | "occupied";

interface Repoint {
    trackId: string;
    oldPath: string;
    newFile: LibraryFile;
    formatLabel: string;
}

function isP2002(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
    );
}

function commitRepoint({
    trackId,
    oldPath,
    newFile,
    formatLabel,
}: Repoint): Promise<string[] | null> {
    return prisma.$transaction(async (transaction) => {
        const { count } = await transaction.track.updateMany({
            where: {
                id: trackId,
                origin: "LOCAL",
                filePath: oldPath,
                removedAt: null,
            },
            data: {
                filePath: newFile.relativePath,
                fileSize: BigInt(newFile.stats.size),
                mime: formatLabel,
                // Older than any file, so the next scan reads the new audio.
                fileModified: new Date(0),
                audioHash: null,
                audioHashedAt: null,
            },
        });
        if (count === 0) return null;
        // Do not rely on the scan for this. Without a stored hash it cannot
        // prove that the audio changed and would keep the old analysis.
        const cachePaths = await applyTrackReplacement(transaction, trackId);
        await transaction.libraryHealthRecord.deleteMany({
            where: { trackId },
        });
        return cachePaths;
    });
}

/**
 * Point one track at its new file and drop everything derived from the old
 * audio. The track keeps its id, so likes, playlists, plays and mappings stay.
 */
export async function repointTrack(repoint: Repoint): Promise<RepointOutcome> {
    try {
        const cachePaths = await commitRepoint(repoint);
        if (!cachePaths) return "changed";
        await removeReplacementCacheFiles(cachePaths);
        return "repointed";
    } catch (error) {
        if (isP2002(error)) return "occupied";
        throw error;
    }
}
