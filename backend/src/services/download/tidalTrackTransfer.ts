/** Validate single-track replies from the TIDAL download sidecar. */
import { z } from "zod";
import { existingFileSchema, type SongFile } from "../songDownload/songFile";
import { hasTidalStatus } from "../tidalDeviceAuth";

const trackDownloadSchema = z.object({
    relative_path: z.string().min(1),
    quality: z
        .string()
        .nullish()
        .transform((value) => value ?? null),
    existing_file: existingFileSchema,
});
const refusalSchema = z.object({
    detail: z.object({
        code: z.enum(["lossless_unavailable", "no_safe_publish"]),
    }),
});

/** Reasons for a refusal that a repeated request cannot change. */
export type TidalTrackRefusal = z.infer<typeof refusalSchema>["detail"]["code"];

/** Rules for one track download. The default refreshes an existing file. */
export interface TidalTrackDownloadOptions {
    /** Never modify, replace or delete a file that is already there. */
    keepExistingFiles?: boolean;
    /** Refuse a stream below lossless quality before writing anything. */
    requireLossless?: boolean;
}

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
export function readTrackRefusal(error: unknown): TidalTrackRefusal | null {
    if (!hasTidalStatus(error, 409)) return null;
    const parsed = refusalSchema.safeParse(error.response.data);
    return parsed.success ? parsed.data.detail.code : null;
}

/** Parse the library file that holds the downloaded track. */
export function readTrackDownload(data: unknown): SongFile {
    const parsed = trackDownloadSchema.safeParse(data);
    if (!parsed.success)
        throw new InvalidTidalTrackDownload("Invalid TIDAL track download");
    const { relative_path, existing_file, quality } = parsed.data;
    return {
        relativePath: relative_path,
        existingFile: existing_file,
        // The sidecar reports the stream's quality, which says nothing about a
        // file that it kept.
        quality: existing_file ? null : quality,
    };
}
