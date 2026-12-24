/** Take the replaced YouTube file out of the visible library, or put it back. */
import { setTimeout as delay } from "node:timers/promises";
import type { DownloadJob } from "@prisma/client";
import { logger } from "../../utils/logger";
import { saveSongProgress } from "../songDownload/songJobProgress";
import type {
    FileClaim,
    SongUpgradeTarget,
} from "../songDownload/songUpgradeTarget";
import { loadHeldFiles, saveArchivePath, saveClaim } from "./heldFiles";
import {
    claimFile,
    fileErrorCode,
    privateNameFor,
    putFileBack,
    takeFromArchive,
} from "./privateFiles";
import { moveToReplacedFiles } from "./replacedFiles";
import { findTargetCopy, type YoutubeCopy } from "./youtubeCopy";

const log = logger.child("YoutubeCopyRetirement");
const MOVE_ATTEMPTS = 3;
const MOVE_RETRY_MS = 1_000;

/** The old file of one upgrade job. */
export interface OldFile {
    job: DownloadJob;
    musicPath: string;
    target: SongUpgradeTarget;
}

function newClaim(replacesPath: string, { file }: YoutubeCopy): FileClaim {
    return {
        path: privateNameFor(replacesPath),
        size: file.stats.size,
        modifiedMs: file.stats.mtimeMs,
    };
}

/** Take the file at the public path, if it looks like the one to replace. */
async function claimVisibleCopy({
    job,
    musicPath,
    target,
}: OldFile): Promise<void> {
    const { replacesPath } = target;
    const copy = await findTargetCopy(musicPath, replacesPath, target);
    if (!copy) return;
    const claim = newClaim(replacesPath, copy);
    if (await saveClaim(job, claim))
        await claimFile(musicPath, replacesPath, claim.path);
}

/** Whether a held file is the inspected one, by its state and its content. */
async function isClaimedCopy(
    { musicPath, target }: OldFile,
    claim: FileClaim,
): Promise<boolean> {
    // The inode is not compared, because union mounts can change it on a rename.
    const copy = await findTargetCopy(musicPath, claim.path, target);
    return (
        copy !== null &&
        copy.file.stats.size === claim.size &&
        copy.file.stats.mtimeMs === claim.modifiedMs
    );
}

/** Put a held file back under a visible name and say so when it is not its own. */
async function releaseHeldFile(
    { job, musicPath, target }: OldFile,
    heldPath: string,
): Promise<string | null> {
    const { replacesPath } = target;
    const visible = await putFileBack(musicPath, heldPath, replacesPath);
    if (visible && visible !== replacesPath)
        log.warn("A library file got a new name because its own was taken", {
            jobId: job.id,
            path: visible,
        });
    return visible;
}

/**
 * Decide about a file that only this job can name. The check comes after the
 * claim, so nobody can swap the file between the two.
 */
async function settleClaim(old: OldFile, claim: FileClaim): Promise<void> {
    const { job, musicPath, target } = old;
    if (!(await isClaimedCopy(old, claim))) {
        await releaseHeldFile(old, claim.path);
        return;
    }
    const replacedFilePath = await moveToReplacedFiles(
        musicPath,
        claim.path,
        target.replacesPath,
        (archivePath) => saveArchivePath(job, archivePath),
    );
    await saveSongProgress(job, { replacedFilePath });
}

async function settleClaims(old: OldFile): Promise<void> {
    // Read the names after claiming, so they include an overlapping attempt's.
    const { claims } = await loadHeldFiles(old.job.id);
    for (const claim of claims)
        await settleClaim(old, claim).catch((error: unknown) => {
            // Another attempt moved the file first.
            if (fileErrorCode(error) !== "ENOENT") throw error;
        });
}

/** Make every held file visible again. Returns the visible paths. */
export async function releaseClaims(old: OldFile): Promise<string[]> {
    const { claims } = await loadHeldFiles(old.job.id);
    const visible: string[] = [];
    for (const claim of claims) {
        const released = await releaseHeldFile(old, claim.path);
        if (released) visible.push(released);
    }
    return visible;
}

/**
 * Hide the replaced file, starting with whatever an interrupted attempt holds.
 * False when it cannot be moved. It is then visible under a public name again.
 */
export async function retireYoutubeCopy(old: OldFile): Promise<boolean> {
    for (let attempt = 1; attempt <= MOVE_ATTEMPTS; attempt += 1) {
        try {
            await claimVisibleCopy(old);
            await settleClaims(old);
            return true;
        } catch (error) {
            log.warn("A replaced YouTube file could not be moved", {
                jobId: old.job.id,
                attempt,
                code: fileErrorCode(error),
            });
            if (attempt < MOVE_ATTEMPTS) await delay(MOVE_RETRY_MS);
        }
    }
    await releaseClaims(old);
    return false;
}

/** Bring the YouTube file back to a visible path, wherever an attempt put it. */
export async function restoreYoutubeCopy(old: OldFile): Promise<string | null> {
    const { job, musicPath, target } = old;
    const released = await releaseClaims(old);
    for (const candidate of [target.replacesPath, ...released])
        if (await findTargetCopy(musicPath, candidate, target))
            return candidate;
    const { archivePaths } = await loadHeldFiles(job.id);
    for (const archivePath of archivePaths) {
        const copy = await findTargetCopy(musicPath, archivePath, target);
        // An unused reservation is empty and holds no recording.
        if (!copy) continue;
        // A crash after this move leaves a claim that every recovery knows.
        const claim = newClaim(target.replacesPath, copy);
        if (!(await saveClaim(job, claim))) return null;
        await takeFromArchive(musicPath, archivePath, claim.path);
        return releaseHeldFile(old, claim.path);
    }
    return null;
}
