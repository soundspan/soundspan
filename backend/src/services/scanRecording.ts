import { promises as fs, type Stats } from "fs";
import * as path from "path";
import { parseFile, type ICommonMetadata } from "music-metadata";
import { logger } from "../utils/logger";
import { isByteCount } from "../utils/recordingBytes";
import {
    canonicalizeVariousArtists,
    extractPrimaryArtist,
    parseArtistFromPath,
} from "../utils/artistNormalization";
import { deriveAudioFormatLabel } from "./audioFormatLabel";
import { extractTrackIdentityTags } from "./trackIdentityTags";

const log = logger.child("ScanRecording");

// Ogg/Opus duration parsing can merge a full picture packet before discarding
// it under skipCovers. Serialize only this fallback to cap retained buffers.
let durationFallbackTail: Promise<void> = Promise.resolve();

function parseFullFileDuration(filePath: string): ReturnType<typeof parseFile> {
    const result = durationFallbackTail.then(
        () => parseFile(filePath, { duration: true, skipCovers: true }),
        () => parseFile(filePath, { duration: true, skipCovers: true }),
    );
    durationFallbackTail = result.then(
        () => undefined,
        () => undefined,
    );
    return result;
}

function folderArtist(relativePath: string): string {
    const folder = path.dirname(relativePath);
    const parsed = parseArtistFromPath(path.basename(folder));
    if (parsed) return parsed;
    // Album directories can sit directly below the primary artist.
    const parent = path.basename(path.dirname(folder));
    if (parent && parent !== "." && parent !== "/") {
        const artist = parseArtistFromPath(parent);
        if (artist) return artist;
        if (parent.length >= 2 && !/^\d+$/.test(parent)) return parent;
    }
    log.warn("Missing artist in tags and directory names");
    return "Unknown Artist";
}

function artistInput(common: ICommonMetadata, relativePath: string) {
    // The album artist keeps featured recordings on the same release.
    const tagged = common.albumArtist || common.artist;
    const rawArtistName = tagged?.trim() ? tagged : folderArtist(relativePath);
    const extractedPrimaryArtist = extractPrimaryArtist(rawArtistName);
    return {
        rawArtistName,
        extractedPrimaryArtist,
        artistName: canonicalizeVariousArtists(extractedPrimaryArtist),
        artistMbid: common.mbArtistId?.[0],
    };
}

/** Reject a replacement observed between the scan decision, metadata read and hash. */
export async function confirmScanSource(
    absolutePath: string,
    observed?: Stats,
): Promise<Stats> {
    const stats = await fs.stat(absolutePath);
    if (!isByteCount(stats.size))
        throw new RangeError("Invalid recording byte count");
    if (
        observed &&
        (observed.size !== stats.size ||
            observed.mtime.getTime() !== stats.mtime.getTime() ||
            observed.ctimeMs !== stats.ctimeMs ||
            observed.dev !== stats.dev ||
            observed.ino !== stats.ino)
    )
        throw new Error("Recording changed during scan");
    return stats;
}

/** Read one file and validate its size before resolving any catalog identities. */
export async function readScanRecording(
    absolutePath: string,
    relativePath: string,
    observed?: Stats,
) {
    let metadata = await parseFile(absolutePath, { skipCovers: true });
    if (!metadata.format.duration)
        metadata = await parseFullFileDuration(absolutePath);
    const stats = await confirmScanSource(absolutePath, observed);
    const { common, format } = metadata;
    return {
        artist: artistInput(common, relativePath),
        albumTitle: common.album || "Unknown Album",
        albumMbid: common.mbReleaseGroupId,
        year: common.year || null,
        fields: {
            title:
                common.title ||
                path.basename(relativePath, path.extname(relativePath)),
            trackNo: common.trackNumber || 0,
            discNo: common.discNumber || 1,
            duration: Math.floor(format.duration || 0),
            mime: deriveAudioFormatLabel(format, relativePath),
            fileModified: stats.mtime,
            fileSize: BigInt(stats.size),
            ...extractTrackIdentityTags(metadata),
        },
    };
}
