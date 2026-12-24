import { z } from "zod";
import { asPlainObject } from "../../utils/plainObject";

const upgradeTargetSchema = z.object({
    /** Library track that keeps its id, likes, playlists and plays. */
    replacesTrackId: z.string().min(1),
    /** YouTube file of that track, relative to the music folder. */
    replacesPath: z.string().min(1),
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
