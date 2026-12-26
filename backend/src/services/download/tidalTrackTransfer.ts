/** Validate track and song replies from the TIDAL download sidecar. */
import { z } from "zod";
import { existingFileSchema, type SongFile } from "../songDownload/songFile";
import { OutdatedSidecarError } from "./outdatedSidecar";
import { hasTidalStatus } from "../tidalDeviceAuth";

const trackDownloadSchema = z.object({
    relative_path: z.string().min(1),
    existing_file: existingFileSchema,
    quality: z
        .string()
        .nullish()
        .transform((value) => value ?? null),
});
// A song reply must say whether it kept a file, so the key is required here.
const savedSongSchema = trackDownloadSchema.extend({
    existing_file: z.enum(["same_track", "other_file"]).nullable(),
});
const refusalSchema = z.object({
    detail: z.object({
        code: z.enum(["lossless_unavailable", "no_safe_publish"]),
    }),
});

/** Reasons for a refusal that a repeated request cannot change. */
export type TidalTrackRefusal = z.infer<typeof refusalSchema>["detail"]["code"];

/**
 * The sidecar refused a track for good: `lossless_unavailable` when a required
 * lossless stream does not exist, `no_safe_publish` when the music folder
 * cannot take a new file without risking an existing one.
 */
export class TidalTrackRefusedError extends Error {
    constructor(readonly reason: TidalTrackRefusal) {
        super(`TIDAL track download refused: ${reason}`);
        this.name = "TidalTrackRefusedError";
    }
}

/** A track download reply without a usable file. */
export class InvalidTidalTrackDownload extends Error {}

/** Read a final refusal from a failed request. Null for any other failure. */
function readTrackRefusal(error: unknown): TidalTrackRefusal | null {
    if (!hasTidalStatus(error, 409)) return null;
    const parsed = refusalSchema.safeParse(error.response.data);
    return parsed.success ? parsed.data.detail.code : null;
}

function invalidReply(): InvalidTidalTrackDownload {
    return new InvalidTidalTrackDownload("Invalid TIDAL track download");
}

function toSongFile({
    relative_path,
    existing_file,
    quality,
}: z.infer<typeof trackDownloadSchema>): SongFile {
    return {
        relativePath: relative_path,
        existingFile: existing_file,
        // The sidecar reports the stream's quality, which says nothing about a
        // file that it kept.
        quality: existing_file ? null : quality,
    };
}

/** Parse the reply of an admin's track download. */
export function readTrackDownload(data: unknown): SongFile {
    const parsed = trackDownloadSchema.safeParse(data);
    if (!parsed.success) throw invalidReply();
    return toSongFile(parsed.data);
}

/** Parse the library file that holds a saved song. */
export function readSavedSong(data: unknown): SongFile {
    const parsed = savedSongSchema.safeParse(data);
    if (!parsed.success) throw invalidReply();
    return toSongFile(parsed.data);
}

/** Turn a song request's final answers into typed errors. */
export function savedSongError(error: unknown): unknown {
    const refusal = readTrackRefusal(error);
    if (refusal) return new TidalTrackRefusedError(refusal);
    // Without this route the sidecar cannot promise to keep existing files.
    return hasTidalStatus(error, 404)
        ? new OutdatedSidecarError("TIDAL")
        : error;
}
