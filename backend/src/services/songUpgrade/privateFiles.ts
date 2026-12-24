/**
 * Moves that never destroy a file somebody else put at a public path. A file is
 * first renamed to a private name that nobody else knows. Only then is it
 * inspected, moved or put back.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

/** Read the code of a file system error. */
export function fileErrorCode(error: unknown): string {
    return typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
        ? error.code
        : "unknown";
}

/** Choose a private name beside a file. It has no audio extension to scan. */
export function privateNameFor(relativePath: string): string {
    return path.join(path.dirname(relativePath), `.soundspan-${randomUUID()}`);
}

async function hashFile(filePath: string): Promise<string> {
    const hash = createHash("sha256");
    await pipeline(createReadStream(filePath), hash);
    return hash.digest("hex");
}

async function syncFile(filePath: string): Promise<void> {
    const handle = await fs.open(filePath, "r+");
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

/**
 * Copy a held file onto a name that belongs to the caller. The copy is written
 * beside that name, flushed and compared before it appears. The source stays.
 */
export async function copyVerified(
    heldPath: string,
    ownedPath: string,
): Promise<void> {
    const partial = path.join(
        path.dirname(ownedPath),
        `.soundspan-${randomUUID()}`,
    );
    try {
        await fs.copyFile(heldPath, partial, constants.COPYFILE_EXCL);
        await syncFile(partial);
        if ((await hashFile(partial)) !== (await hashFile(heldPath)))
            throw new Error("Copy of a library file is incomplete");
        await fs.rename(partial, ownedPath);
    } catch (error) {
        await fs.unlink(partial).catch(() => undefined);
        throw error;
    }
}

/** Take whatever is at a public path. False when nothing is there any more. */
export async function claimFile(
    musicPath: string,
    relativePath: string,
    privatePath: string,
): Promise<boolean> {
    try {
        await fs.rename(
            path.join(musicPath, relativePath),
            path.join(musicPath, privatePath),
        );
        return true;
    } catch (error) {
        if (fileErrorCode(error) === "ENOENT") return false;
        throw error;
    }
}

function uniqueVisibleName(relativePath: string): string {
    const { dir, name, ext } = path.parse(relativePath);
    const suffix = randomUUID().slice(0, 8);
    return path.join(dir, `${name} (soundspan ${suffix})${ext}`);
}

async function moveToUniqueName(
    musicPath: string,
    heldPath: string,
    wantedPath: string,
): Promise<string | null> {
    const visible = uniqueVisibleName(wantedPath);
    try {
        return (await claimFile(musicPath, heldPath, visible)) ? visible : null;
    } catch (error) {
        if (fileErrorCode(error) !== "EXDEV") throw error;
        // Union mount. The held file stays as a second copy, out of sight.
        await copyVerified(
            path.join(musicPath, heldPath),
            path.join(musicPath, visible),
        );
        return visible;
    }
}

/**
 * Give a private file a visible name again without replacing anything: its
 * wanted name when that is free, else a unique one beside it. Returns the
 * visible path, or null when the private file is gone.
 */
export async function putFileBack(
    musicPath: string,
    privatePath: string,
    wantedPath: string,
): Promise<string | null> {
    const held = path.join(musicPath, privatePath);
    try {
        // A hard link fails when the name is taken, unlike a rename.
        await fs.link(held, path.join(musicPath, wantedPath));
    } catch (error) {
        if (fileErrorCode(error) === "ENOENT") return null;
        return moveToUniqueName(musicPath, privatePath, wantedPath);
    }
    // The file keeps its public name. Only the private one goes away.
    await fs.unlink(held);
    return wantedPath;
}
