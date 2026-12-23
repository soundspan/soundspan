/**
 * Resolves the file that this server serves for a local track. Playback and
 * device transfers share it, so both serve the same bytes for one quality.
 */
import { config } from "../config";
import { ErrorCode } from "../utils/errors";
import { safeResolvePath } from "../utils/safeResolvePath";
import type { AudioStreamingService, Quality } from "./audioStreaming";

/** A local recording whose path was already checked against the music root. */
export interface LocalRecording {
    trackId: string;
    fileModified: Date;
    absolutePath: string;
}

type ServedFile = Awaited<
    ReturnType<AudioStreamingService["getStreamFilePath"]>
>;

/** Returns the path inside the music root, or null when it is outside. */
export function resolveMusicPath(filePath: string): string | null {
    return safeResolvePath(
        config.music.musicPath,
        filePath.replace(/\\/g, "/"),
    );
}

function isMissingEncoder(error: unknown): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === ErrorCode.FFMPEG_NOT_FOUND
    );
}

/** Resolves or encodes the file. Without FFmpeg the original is served. */
export async function resolveServedFile(
    service: AudioStreamingService,
    { trackId, fileModified, absolutePath }: LocalRecording,
    quality: Quality,
): Promise<ServedFile> {
    try {
        return await service.getStreamFilePath(
            trackId,
            quality,
            fileModified,
            absolutePath,
        );
    } catch (error) {
        if (quality === "original" || !isMissingEncoder(error)) throw error;
        return service.getStreamFilePath(
            trackId,
            "original",
            fileModified,
            absolutePath,
        );
    }
}
