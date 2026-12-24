/** Resolve paths to files that the library scanner would index. */
import * as fs from "fs";
import * as path from "path";
import { safeResolvePath } from "../utils/safeResolvePath";

/** One regular file reached without symbolic links below the music folder. */
export interface LibraryFile {
    absolutePath: string;
    relativePath: string;
    stats: fs.Stats;
}

/** A library file, or why a path is not one. */
export type LibraryFileLookup =
    { kind: "file"; file: LibraryFile } | { kind: "missing" | "refused" };

function errorCode(error: unknown): unknown {
    return typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
}

/** The scanner never enters a folder whose name starts with a dot. */
export function isInHiddenFolder(relativePath: string): boolean {
    return path
        .dirname(relativePath)
        .split(path.sep)
        .some((segment) => segment.startsWith(".") && segment !== ".");
}

async function inspectFile(
    musicPath: string,
    absolutePath: string,
    relativePath: string,
): Promise<LibraryFileLookup> {
    const stats = await fs.promises.lstat(absolutePath);
    if (!stats.isFile()) return { kind: "refused" };
    // The music folder itself may be a link. Nothing below it may be one.
    const [root, real] = await Promise.all([
        fs.promises.realpath(musicPath),
        fs.promises.realpath(absolutePath),
    ]);
    return real === path.join(root, relativePath)
        ? { kind: "file", file: { absolutePath, relativePath, stats } }
        : { kind: "refused" };
}

/**
 * Look up a path below the music folder with the full scanner's rules: a
 * regular file, no symbolic link in any folder, and no hidden folder unless
 * the caller asks for one.
 */
export async function lookUpLibraryFile(
    musicPath: string,
    requestedPath: string,
    options: { allowHiddenFolder?: boolean } = {},
): Promise<LibraryFileLookup> {
    const absolutePath = safeResolvePath(musicPath, requestedPath);
    if (!absolutePath) return { kind: "refused" };
    const relativePath = path.relative(path.resolve(musicPath), absolutePath);
    if (!options.allowHiddenFolder && isInHiddenFolder(relativePath))
        return { kind: "refused" };
    try {
        return await inspectFile(musicPath, absolutePath, relativePath);
    } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
        throw error;
    }
}
