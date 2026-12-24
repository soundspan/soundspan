import { setTimeout as delay } from "node:timers/promises";
import { moveToReplacedFiles } from "./replacedFiles";
import { findYoutubeCopy } from "./youtubeCopy";

const MOVE_ATTEMPTS = 3;
const MOVE_RETRY_MS = 1_000;

/** Where the replaced YouTube file is now. */
export type RetiredCopy =
    | { kind: "moved"; path: string }
    /** The path is empty or holds a file that is not soundspan's to move. */
    | { kind: "gone" }
    | { kind: "failed"; code: string };

function errorCode(error: unknown): string {
    return typeof error === "object" &&
        error !== null &&
        "code" in error &&
        typeof error.code === "string"
        ? error.code
        : "unknown";
}

/**
 * Move the YouTube file out of the visible library. The file is read again
 * before each attempt, so a file that somebody put there meanwhile stays.
 */
export async function retireYoutubeCopy(
    musicPath: string,
    relativePath: string,
): Promise<RetiredCopy> {
    let code = "unknown";
    for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt += 1) {
        try {
            const copy = await findYoutubeCopy(musicPath, relativePath);
            if (!copy) return { kind: "gone" };
            return {
                kind: "moved",
                path: await moveToReplacedFiles(musicPath, copy),
            };
        } catch (error) {
            code = errorCode(error);
            if (attempt < MOVE_ATTEMPTS) await delay(MOVE_RETRY_MS);
        }
    }
    return { kind: "failed", code };
}
