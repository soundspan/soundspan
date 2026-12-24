/**
 * The hidden folder that keeps every replaced YouTube file. Nothing in
 * soundspan deletes files from it.
 */
import { randomUUID } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { LibraryFile } from "../libraryFile";

/** Folder below the music folder. The scanner skips it because of the dot. */
export const REPLACED_FILES_FOLDER = ".soundspan-replaced";
const MAX_NAME_ATTEMPTS = 1_000;

function hasErrorCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === code
    );
}

/** Create a real folder below the music folder and refuse links on the way. */
async function ensureRealFolder(
    musicPath: string,
    relativePath: string,
): Promise<string> {
    const folder = path.join(musicPath, relativePath);
    await fs.mkdir(folder, { recursive: true });
    const [root, real] = await Promise.all([
        fs.realpath(musicPath),
        fs.realpath(folder),
    ]);
    if (real !== path.join(root, relativePath))
        throw new Error("Replaced-files folder is not inside the library");
    return folder;
}

/** Prove that a later move can work: both folders accept changes. */
export async function canKeepReplacedFile(
    musicPath: string,
    file: LibraryFile,
): Promise<boolean> {
    try {
        await fs.access(
            path.dirname(file.absolutePath),
            constants.W_OK | constants.X_OK,
        );
        const folder = await ensureRealFolder(musicPath, REPLACED_FILES_FOLDER);
        const probe = path.join(folder, `.probe-${randomUUID()}`);
        await fs.writeFile(probe, "", { flag: "wx" });
        await fs.unlink(probe);
        return true;
    } catch {
        return false;
    }
}

function numberedPath(filePath: string, attempt: number): string {
    if (attempt === 0) return filePath;
    const { dir, name, ext } = path.parse(filePath);
    return path.join(dir, `${name} (${attempt})${ext}`);
}

/**
 * Reserve a free name with an empty file that only this move knows. Replacing
 * that file later cannot overwrite anybody's audio.
 */
async function reserveName(wanted: string): Promise<string> {
    for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
        const candidate = numberedPath(wanted, attempt);
        try {
            await fs.writeFile(candidate, "", { flag: "wx" });
            return candidate;
        } catch (error) {
            if (!hasErrorCode(error, "EEXIST")) throw error;
        }
    }
    throw new Error("No free name for a replaced file");
}

async function releaseName(reserved: string): Promise<void> {
    const stats = await fs.lstat(reserved).catch(() => null);
    if (stats?.isFile() && stats.size === 0) await fs.unlink(reserved);
}

function isSameFile(first: Stats, second: Stats): boolean {
    return (
        first.dev === second.dev &&
        first.ino === second.ino &&
        first.size === second.size &&
        first.mtimeMs === second.mtimeMs
    );
}

async function requireUnchanged(file: LibraryFile): Promise<void> {
    if (!isSameFile(await fs.lstat(file.absolutePath), file.stats))
        throw new Error("The replaced file changed before its move");
}

async function syncFile(filePath: string): Promise<void> {
    const handle = await fs.open(filePath, "r+");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

/** Union mounts refuse a rename between branches. Copy, prove, then remove. */
async function copyAcrossBranches(
    file: LibraryFile,
    reserved: string,
): Promise<void> {
    const partial = path.join(
        path.dirname(reserved),
        `.partial-${randomUUID()}`,
    );
    try {
        await fs.copyFile(file.absolutePath, partial, constants.COPYFILE_EXCL);
        await syncFile(partial);
        if ((await fs.stat(partial)).size !== file.stats.size)
            throw new Error("Copy of a replaced file is incomplete");
        await requireUnchanged(file);
        await fs.rename(partial, reserved);
    } catch (error) {
        await fs.unlink(partial).catch(() => undefined);
        throw error;
    }
    await requireUnchanged(file);
    await fs.unlink(file.absolutePath);
}

/**
 * Move one inspected file into the hidden folder under its old relative path.
 * Never overwrites. Returns the new path relative to the music folder. Throws
 * ENOENT when another attempt has already moved the file.
 */
export async function moveToReplacedFiles(
    musicPath: string,
    file: LibraryFile,
): Promise<string> {
    const relativePath = path.join(REPLACED_FILES_FOLDER, file.relativePath);
    const folder = await ensureRealFolder(
        musicPath,
        path.dirname(relativePath),
    );
    const reserved = await reserveName(
        path.join(folder, path.basename(relativePath)),
    );
    try {
        await requireUnchanged(file);
        await fs.rename(file.absolutePath, reserved).catch((error: unknown) => {
            if (!hasErrorCode(error, "EXDEV")) throw error;
            return copyAcrossBranches(file, reserved);
        });
    } catch (error) {
        await releaseName(reserved);
        throw error;
    }
    return path.relative(path.resolve(musicPath), reserved);
}
