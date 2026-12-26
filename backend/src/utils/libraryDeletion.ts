import fs from "fs";
import path from "path";
import { config } from "../config";
import { safeResolvePath } from "./safeResolvePath";
import { logger } from "./logger";

/** Resolved, validated filesystem target for a persisted track path. */
export interface PersistedTrackDeletionPath {
    absolutePath: string;
    pathParts: string[];
}

/** Resolves a persisted relative track path beneath the configured music root. */
export const resolvePersistedTrackDeletionPath = (
    persistedPath: string,
): PersistedTrackDeletionPath | null => {
    // On Linux a backslash is part of a name, so `A\B` is not `A/B`.
    const normalizedPath = persistedPath.split(path.sep).join("/");
    if (
        path.posix.isAbsolute(normalizedPath) ||
        path.win32.isAbsolute(persistedPath)
    ) {
        return null;
    }

    const pathParts = normalizedPath.split("/").filter(Boolean);
    if (
        pathParts.length === 0 ||
        pathParts.some((part) => part === "." || part === "..")
    ) {
        return null;
    }

    const absolutePath = safeResolvePath(
        config.music.musicPath,
        normalizedPath,
    );
    return absolutePath ? { absolutePath, pathParts } : null;
};

/** Scoped logger shared by library deletion handlers. */
export const libraryDeletionLogger = logger.child("LibraryDeletion");

/** Whether the file still has the size of the scanned recording. */
function isScannedFile(file: string, scannedSize?: bigint): boolean {
    return !scannedSize || BigInt(fs.statSync(file).size) === scannedSize;
}

function deleteTrackFile(
    persistedPath: string,
    scannedSize?: bigint,
): string | null {
    const target = resolvePersistedTrackDeletionPath(persistedPath);
    if (!target) {
        libraryDeletionLogger.warn("Skipped unsafe persisted track path");
        return null;
    }
    try {
        if (!fs.existsSync(target.absolutePath)) return null;
        if (!isScannedFile(target.absolutePath, scannedSize)) {
            libraryDeletionLogger.warn(
                "Kept a file that changed after the last scan",
            );
            return null;
        }
        fs.unlinkSync(target.absolutePath);
        return path.dirname(target.absolutePath);
    } catch (error) {
        libraryDeletionLogger.warn("Could not delete track file", { error });
        return null;
    }
}

/** Remove a folder and its parents while they are empty. */
function removeEmptiedFolders(folder: string): void {
    const root = path.resolve(config.music.musicPath);
    let current = folder;
    try {
        while (current.startsWith(root + path.sep)) {
            if (fs.readdirSync(current).length > 0) return;
            fs.rmdirSync(current);
            current = path.dirname(current);
        }
    } catch (error) {
        libraryDeletionLogger.warn("Could not remove an emptied folder", {
            error,
        });
    }
}

interface CatalogTrackFile {
    filePath: string | null;
    fileSize?: bigint;
    removedAt?: Date | null;
}

/**
 * Delete the files of catalog tracks and the folders that this empties. The
 * music folder is shared with other programs, so a file without a deleted track
 * always stays. Artwork and playlists stay too. Returns the number of deleted files.
 */
export function deleteTrackFiles(tracks: readonly CatalogTrackFile[]): number {
    const folders: string[] = [];
    for (const { filePath, fileSize, removedAt } of tracks) {
        // A new file can have the path of a track that left the library.
        const folder =
            filePath && !removedAt && deleteTrackFile(filePath, fileSize);
        if (folder) folders.push(folder);
    }
    for (const folder of new Set(folders)) removeEmptiedFolders(folder);
    return folders.length;
}
