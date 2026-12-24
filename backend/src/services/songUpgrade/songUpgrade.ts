/**
 * Replace a song that soundspan downloaded from YouTube with a lossless TIDAL
 * download. Every attempt starts from the database and the files, so repeated
 * and overlapping attempts of one job end in the same state.
 */
import type { DownloadJob } from "@prisma/client";
import { config } from "../../config";
import { prisma } from "../../utils/db";
import { logger } from "../../utils/logger";
import { getSystemSettings } from "../../utils/systemSettings";
import { lookUpLibraryFile, type LibraryFile } from "../libraryFile";
import {
    finishSongJob,
    requestSongScan,
} from "../songDownload/songDownloadCompletion";
import { SongDownloadError } from "../songDownload/songDownloadError";
import { readRecordedSongFile, type SongFile } from "../songDownload/songFile";
import { saveSongProgress } from "../songDownload/songJobProgress";
import { downloadSong } from "../songDownload/songProviderDownload";
import {
    readUpgradeTarget,
    type SongUpgradeTarget,
} from "../songDownload/songUpgradeTarget";
import { findLibraryPresence } from "../songSave/libraryPresence";
import { toTidalSong } from "../songSave/providerSong";
import { canKeepReplacedFile } from "./replacedFiles";
import {
    type OldFile,
    releaseClaims,
    restoreYoutubeCopy,
    retireYoutubeCopy,
} from "./retireYoutubeCopy";
import { holdsRecording, readSongAudio, type SongAudio } from "./songAudio";
import { repointTrack } from "./trackRepoint";
import { allowsUpgrades, findUpgradeTarget } from "./upgradeEligibility";
import { findTargetCopy } from "./youtubeCopy";

const log = logger.child("SongUpgrade");

/** One upgrade job and the TIDAL track that it downloads. */
export interface SongUpgrade {
    job: DownloadJob;
    trackId: number;
    target: SongUpgradeTarget;
}

const musicPath = () => config.music.musicPath;
const oldFileOf = ({ job, target }: SongUpgrade): OldFile => ({
    job,
    target,
    musicPath: musicPath(),
});

async function usesPath(trackId: string, filePath: string): Promise<boolean> {
    const track = await prisma.track.findUnique({
        where: { id: trackId },
        select: { filePath: true },
    });
    return track?.filePath === filePath;
}

/**
 * Return the new path once this or an overlapping attempt has pointed the track
 * at it. The path is saved on the job before the track changes.
 */
async function findRepointedPath({
    job,
    target,
}: SongUpgrade): Promise<string | null> {
    const row = await prisma.downloadJob.findUnique({
        where: { id: job.id },
        select: { metadata: true },
    });
    const newPath = readUpgradeTarget(row?.metadata)?.replacementPath;
    return newPath && (await usesPath(target.replacesTrackId, newPath))
        ? newPath
        : null;
}

/** Finish without a replacement. The song is in the library either way. */
async function keepYoutubeCopy(
    upgrade: SongUpgrade,
    reason: string,
): Promise<void> {
    const newPath = await findRepointedPath(upgrade);
    if (newPath) return finishReplacement(upgrade, newPath);
    log.info("Kept a YouTube copy", { jobId: upgrade.job.id, reason });
    await finishSongJob(upgrade.job, {
        statusText: `Kept the YouTube copy: ${reason}`,
    });
}

/** The TIDAL file exists but cannot take over, so the library shows both. */
async function keepBoth(
    upgrade: SongUpgrade,
    newPath: string,
    reason: string,
): Promise<void> {
    const repointed = await findRepointedPath(upgrade);
    if (repointed) return finishReplacement(upgrade, repointed);
    log.warn("Kept a YouTube copy next to its TIDAL download", {
        jobId: upgrade.job.id,
        reason,
    });
    await requestSongScan(upgrade.job, newPath);
    await finishSongJob(upgrade.job, {
        statusText: `Kept both copies: ${reason}`,
    });
}

/** Repeat every check of the decision, because the library may have changed. */
async function isStillEligible({
    trackId,
    target,
}: SongUpgrade): Promise<boolean> {
    const [settings, row] = await Promise.all([
        getSystemSettings(true),
        prisma.trackTidal.findUnique({ where: { tidalId: trackId } }),
    ]);
    const song = row && toTidalSong(row);
    if (!song || !settings || !allowsUpgrades(settings)) return false;
    const current = await findUpgradeTarget(
        song,
        await findLibraryPresence(song),
    );
    return (
        current?.replacesTrackId === target.replacesTrackId &&
        current.replacesPath === target.replacesPath &&
        current.replacesIdentity === target.replacesIdentity
    );
}

async function canStart(upgrade: SongUpgrade): Promise<boolean> {
    if (!(await isStillEligible(upgrade))) return false;
    const { target } = upgrade;
    const copy = await findTargetCopy(musicPath(), target.replacesPath, target);
    return copy !== null && canKeepReplacedFile(musicPath(), copy.file);
}

/** Null when TIDAL has no lossless stream. Other failures keep their meaning. */
async function downloadLossless(trackId: number): Promise<SongFile | null> {
    try {
        return await downloadSong(
            { provider: "tidal", trackId },
            { automatic: true, requireLossless: true },
        );
    } catch (error) {
        if (
            error instanceof SongDownloadError &&
            error.failure === "Song is not available in lossless quality"
        )
            return null;
        throw error;
    }
}

type Replacement =
    | { kind: "valid"; file: LibraryFile; audio: SongAudio }
    /** Missing, a link or unreadable, so the track cannot play it. */
    | { kind: "gone" }
    /** A playable file that is not this lossless TIDAL download. */
    | { kind: "different" };

/** Check the new file on disk, never what the database or the sidecar said. */
async function readReplacement(
    { trackId }: SongUpgrade,
    newPath: string,
): Promise<Replacement> {
    const lookup = await lookUpLibraryFile(musicPath(), newPath);
    if (lookup.kind !== "file") return { kind: "gone" };
    const audio = await readSongAudio(lookup.file).catch(() => null);
    if (!audio) return { kind: "gone" };
    return audio.lossless === true && audio.identities.has(`tidal:${trackId}`)
        ? { kind: "valid", file: lookup.file, audio }
        : { kind: "different" };
}

/**
 * The track points at a file that is gone. Give it the YouTube file back if any
 * attempt still has it.
 */
async function recoverYoutubeCopy(
    upgrade: SongUpgrade,
    newPath: string,
): Promise<void> {
    const { job, target } = upgrade;
    const oldPath = await restoreYoutubeCopy(oldFileOf(upgrade));
    const copy =
        oldPath && (await findTargetCopy(musicPath(), oldPath, target));
    if (copy) {
        const outcome = await repointTrack({
            trackId: target.replacesTrackId,
            oldPath: newPath,
            newFile: copy.file,
            formatLabel: copy.formatLabel,
        });
        await requestSongScan(job, copy.file.relativePath);
        log.warn("Restored a YouTube copy because its replacement is gone", {
            jobId: job.id,
            outcome,
        });
    }
}

/**
 * Leave the library playable when the queue gives up on an upgrade. Files held
 * under private names become visible, and a track whose TIDAL file is gone gets
 * its YouTube file back.
 */
export async function settleFailedUpgrade(upgrade: SongUpgrade): Promise<void> {
    const newPath = await findRepointedPath(upgrade);
    if (newPath) {
        const { kind } = await readReplacement(upgrade, newPath);
        if (kind === "gone") return recoverYoutubeCopy(upgrade, newPath);
    }
    await releaseClaims(oldFileOf(upgrade));
}

/** The track uses the new file. Hide the old one and index the new one. */
async function finishReplacement(
    upgrade: SongUpgrade,
    newPath: string,
): Promise<void> {
    const { job } = upgrade;
    // An interrupted attempt can resume long after its download.
    const { kind } = await readReplacement(upgrade, newPath);
    if (kind === "gone") {
        await recoverYoutubeCopy(upgrade, newPath);
        // The queue tries again and downloads the song once more.
        throw new SongDownloadError("The TIDAL file disappeared", true);
    }
    if (kind === "different") {
        await releaseClaims(oldFileOf(upgrade));
        await requestSongScan(job, newPath);
        return finishSongJob(job, {
            statusText: "Kept both copies: somebody changed the TIDAL file",
        });
    }
    const hidden = await retireYoutubeCopy(oldFileOf(upgrade));
    await requestSongScan(job, newPath);
    await finishSongJob(job, {
        statusText: hidden
            ? "Replaced the YouTube copy"
            : "Replaced the YouTube copy, but its file could not be moved",
    });
}

const KEEP_BOTH_REASONS = {
    occupied: "the TIDAL file is already in the library",
    changed: "the library changed meanwhile",
} as const;

async function replaceTrackFile(
    upgrade: SongUpgrade,
    newPath: string,
): Promise<void> {
    const { job, target } = upgrade;
    const replacement = await readReplacement(upgrade, newPath);
    if (
        replacement.kind !== "valid" ||
        newPath === target.replacesPath ||
        // The file's tag names a version, such as "Live", that TIDAL's track
        // title leaves out.
        !holdsRecording(replacement.audio, target)
    )
        return keepBoth(
            upgrade,
            newPath,
            "the TIDAL file is not the same song",
        );
    if (!(await canStart(upgrade)))
        return keepBoth(upgrade, newPath, KEEP_BOTH_REASONS.changed);
    if (!(await saveSongProgress(job, { replacementPath: newPath })))
        return keepBoth(upgrade, newPath, "the download has already ended");
    const outcome = await repointTrack({
        trackId: target.replacesTrackId,
        oldPath: target.replacesPath,
        newFile: replacement.file,
        formatLabel: replacement.audio.formatLabel,
    });
    return outcome === "repointed"
        ? finishReplacement(upgrade, newPath)
        : keepBoth(upgrade, newPath, KEEP_BOTH_REASONS[outcome]);
}

/** A recorded download counts only while its file is still there. */
async function readUsableReceipt(job: DownloadJob): Promise<SongFile | null> {
    const file = readRecordedSongFile(job.metadata);
    if (!file) return null;
    const { kind } = await lookUpLibraryFile(musicPath(), file.relativePath);
    return kind === "file" ? file : null;
}

/** Run or resume one upgrade job. */
export async function runSongUpgrade(upgrade: SongUpgrade): Promise<void> {
    const { job, trackId } = upgrade;
    const repointed = await findRepointedPath(upgrade);
    if (repointed) return finishReplacement(upgrade, repointed);
    const recorded = await readUsableReceipt(job);
    if (!recorded && !(await canStart(upgrade)))
        return keepYoutubeCopy(
            upgrade,
            "it no longer qualifies for a replacement",
        );
    const file = recorded ?? (await downloadLossless(trackId));
    if (!file) return keepYoutubeCopy(upgrade, "TIDAL has no lossless version");
    if (file.existingFile === "other_file")
        return keepYoutubeCopy(upgrade, "another file has the TIDAL path");
    if (!recorded) await saveSongProgress(job, { ...file });
    await replaceTrackFile(upgrade, file.relativePath);
}
