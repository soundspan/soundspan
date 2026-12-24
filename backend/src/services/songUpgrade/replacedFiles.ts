/**
 * The hidden folder that keeps every replaced YouTube file. Nothing in
 * soundspan deletes files from it.
 */
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { LibraryFile } from "../libraryFile";
import { copyVerified, fileErrorCode, supportsSafeLinks } from "./privateFiles";

/** Folder below the music folder. The scanner skips it because of the dot. */
export const REPLACED_FILES_FOLDER = ".soundspan-replaced";
const MAX_NAME_ATTEMPTS = 1_000;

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

async function acceptsNewFiles(folder: string): Promise<void> {
    const probe = path.join(folder, `.probe-${randomUUID()}`);
    await fs.writeFile(probe, "", { flag: "wx" });
    await fs.unlink(probe);
}

/** Prove that a later move can work, and that it can be undone exactly. */
export async function canKeepReplacedFile(
    musicPath: string,
    file: LibraryFile,
): Promise<boolean> {
    try {
        await acceptsNewFiles(
            await ensureRealFolder(musicPath, REPLACED_FILES_FOLDER),
        );
        return await supportsSafeLinks(path.dirname(file.absolutePath));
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
            if (fileErrorCode(error) !== "EEXIST") throw error;
        }
    }
    throw new Error("No free name for a replaced file");
}

async function releaseName(reserved: string): Promise<void> {
    const stats = await fs.lstat(reserved).catch(() => null);
    if (stats?.isFile() && stats.size === 0) await fs.unlink(reserved);
}

/**
 * Move a file that is held under a private name into the hidden folder, under
 * its original relative path. Never overwrites. Reports the reserved path before
 * the move and returns it, relative to the music folder. Throws ENOENT when another attempt has moved the file.
 */
export async function moveToReplacedFiles(
    musicPath: string,
    privatePath: string,
    originalPath: string,
    saveReservation: (archivePath: string) => Promise<void>,
): Promise<string> {
    const held = path.join(musicPath, privatePath);
    const relativePath = path.join(REPLACED_FILES_FOLDER, originalPath);
    const folder = await ensureRealFolder(
        musicPath,
        path.dirname(relativePath),
    );
    const reserved = await reserveName(
        path.join(folder, path.basename(relativePath)),
    );
    const archivePath = path.relative(path.resolve(musicPath), reserved);
    try {
        await saveReservation(archivePath);
        await fs.rename(held, reserved).catch(async (error: unknown) => {
            if (fileErrorCode(error) !== "EXDEV") throw error;
            // Union mounts refuse a rename between branches. The held name is
            // private, so it goes away only after its content has a copy.
            await copyVerified(held, reserved);
            await fs.unlink(held);
        });
    } catch (error) {
        await releaseName(reserved);
        throw error;
    }
    return archivePath;
}
