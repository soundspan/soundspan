import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";

const upgradeTargetSchema = z.object({
    /** Library track that keeps its id, likes, playlists and plays. */
    replacesTrackId: z.string().min(1),
    /** YouTube file of that track, relative to the music folder. */
    replacesPath: z.string().min(1),
    /** Exact identity that the file carried when it was chosen. */
    replacesIdentity: z.string().regex(/^ytmusic:[A-Za-z0-9_-]{11}$/),
    /** Recording that both the old and the new file must hold. */
    recordingTitle: z.string().min(1),
    recordingArtist: z.string().min(1),
    recordingAlbum: z.string().min(1),
    /** Seconds. */
    recordingDuration: z.number().positive(),
    /** New file, saved before the track points at it. */
    replacementPath: z.string().min(1).optional(),
});

/** The YouTube copy that one TIDAL song job may replace, with its progress. */
export type SongUpgradeTarget = z.infer<typeof upgradeTargetSchema>;

/** Read the upgrade that a song job carries. Null for an ordinary download. */
export function readUpgradeTarget(metadata: unknown): SongUpgradeTarget | null {
    const parsed = upgradeTargetSchema.safeParse(asPlainObject(metadata));
    return parsed.success ? parsed.data : null;
}

const claimSchema = z.object({
    /** Private name, relative to the music folder. */
    path: z.string().min(1),
    /** Size and time of the inspected file. A rename keeps both. */
    size: z.number(),
    modifiedMs: z.number(),
});

/** One private name of the old file, saved before the file gets it. */
export type FileClaim = z.infer<typeof claimSchema>;

const heldFilesSchema = z.object({
    /** Every claim that an attempt of this job made, oldest first. */
    claims: z.array(claimSchema).default([]),
    /**
     * Names reserved for the old file in the hidden folder, each saved before a
     * move. An unused reservation is an empty file or gone.
     */
    archivePaths: z.array(z.string().min(1)).default([]),
});

/** Where attempts of one job have put the old file. */
export type HeldYoutubeFiles = z.infer<typeof heldFilesSchema>;

/** Read where the old file can be, for a job that did not finish. */
export function readHeldFiles(metadata: unknown): HeldYoutubeFiles {
    const parsed = heldFilesSchema.safeParse(asPlainObject(metadata));
    return parsed.success ? parsed.data : { claims: [], archivePaths: [] };
}
