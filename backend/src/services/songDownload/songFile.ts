import path from "node:path";
import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";
import { safeResolvePath } from "../../utils/safeResolvePath";

/**
 * Why a provider kept a file instead of writing one: `same_track` is this song
 * from an earlier download, `other_file` is an unidentified file at its path.
 */
export const existingFileSchema = z
    .enum(["same_track", "other_file"])
    .nullish()
    .transform((value) => value ?? null);

/** Metadata keys of a downloaded file on its job row. */
const songFileSchema = z.object({
    relativePath: z.string().min(1),
    existingFile: existingFileSchema,
    /** Quality of a file that this job wrote. Null for a kept file. */
    quality: z
        .string()
        .nullish()
        .transform((value) => value ?? null),
});

/** The library file that holds one downloaded song. */
export type SongFile = z.infer<typeof songFileSchema>;

/** Read the file recorded by an earlier attempt of the same job. */
export function readRecordedSongFile(metadata: unknown): SongFile | null {
    const parsed = songFileSchema.safeParse(asPlainObject(metadata));
    return parsed.success ? parsed.data : null;
}

/** Normalize a provider path below the music folder. Null when it escapes. */
export function libraryRelativePath(
    musicPath: string,
    relativePath: string,
): string | null {
    const file = safeResolvePath(musicPath, relativePath);
    return file && path.relative(path.resolve(musicPath), file);
}
