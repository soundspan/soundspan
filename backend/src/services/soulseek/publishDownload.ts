import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { fileErrorCode } from "../songUpgrade/privateFiles";

const MAX_NAMES = 20;

/** Copy to a name that must be free, and remove the copy when it is incomplete. */
async function copyExclusively(staged: string, target: string): Promise<void> {
    const output = await fs.open(target, "wx");
    try {
        await output.writeFile(createReadStream(staged));
        await output.sync();
    } catch (error) {
        // Another program can have put its own file there meanwhile.
        const [created, current] = await Promise.all([
            output.stat(),
            fs.lstat(target).catch(() => null),
        ]);
        if (current?.ino === created.ino && current.dev === created.dev)
            await fs.unlink(target);
        throw error;
    } finally {
        await output.close();
    }
}

/** Give a staged file a new name. False when another file has the name. */
async function linkOrCopy(
    staged: string,
    target: string,
    signal?: AbortSignal,
): Promise<boolean> {
    try {
        await fs.link(staged, target);
        return true;
    } catch (error) {
        if (fileErrorCode(error) === "EEXIST") return false;
    }
    signal?.throwIfAborted();
    try {
        // Some shares have no hard links.
        await copyExclusively(staged, target);
        return true;
    } catch (error) {
        if (fileErrorCode(error) === "EEXIST") return false;
        throw error;
    }
}

function nameFor(target: string, attempt: number): string {
    if (attempt === 1) return target;
    const { dir, name, ext } = path.parse(target);
    return path.join(dir, `${name} (${attempt})${ext}`);
}

async function hasSize(filePath: string, size: number): Promise<boolean> {
    const stats = await fs.stat(filePath).catch(() => null);
    return stats?.isFile() === true && stats.size === size;
}

/**
 * Move a finished download into the library without replacing a file. A taken
 * name with the same size counts as the same file. Otherwise the download gets a
 * numbered name. Returns the library path of the song.
 */
export async function publishDownload(
    staged: string,
    target: string,
    signal?: AbortSignal,
): Promise<string> {
    const { size } = await fs.stat(staged);
    for (let attempt = 1; attempt <= MAX_NAMES; attempt++) {
        signal?.throwIfAborted();
        const candidate = nameFor(target, attempt);
        if (
            (await linkOrCopy(staged, candidate, signal)) ||
            (await hasSize(candidate, size))
        ) {
            await fs.unlink(staged);
            return candidate;
        }
    }
    throw new Error("Every name for the downloaded song is taken");
}
