import type { ResolvedMediaSource } from "@soundspan/media-metadata-contract";
import { z } from "zod";

const count = z.int().nonnegative();
const resolvedTrack = z
    .object({
        index: count,
        artist: z.string(),
        title: z.string(),
        album: z.string().optional(),
        trackId: z.string().optional(),
        trackYtMusicId: z.string().optional(),
        trackTidalId: z.string().optional(),
        source: z.enum(["local", "youtube", "tidal", "unresolved"] satisfies (
            ResolvedMediaSource | "unresolved"
        )[]),
        confidence: z.number().min(0).max(100),
    })
    .refine((track) => {
        if (track.source === "local") return Boolean(track.trackId);
        if (track.source === "youtube") return Boolean(track.trackYtMusicId);
        if (track.source === "tidal") return Boolean(track.trackTidalId);
        return true;
    }, "Missing track identifier for the selected source");

/** Validate the preview submitted for execution before looking up its references. */
export const playlistPreviewSchema = z.object({
    playlistName: z.string(),
    resolved: z.array(resolvedTrack),
    summary: z.object({
        total: count,
        local: count,
        youtube: count,
        tidal: count,
        unresolved: count,
    }),
});

/** Result shared by provider and file previews. */
export type PlaylistPreview = z.infer<typeof playlistPreviewSchema>;

/** One source entry, including its position and local or remote match. */
export type ResolvedTrack = z.infer<typeof resolvedTrack>;

/** Count each entry once, preserving source order and duplicate positions. */
export function buildPlaylistPreview(
    playlistName: string,
    resolved: ResolvedTrack[],
): PlaylistPreview {
    const summary = {
        total: resolved.length,
        local: 0,
        youtube: 0,
        tidal: 0,
        unresolved: 0,
    };
    for (const track of resolved) summary[track.source] += 1;
    return { playlistName, resolved, summary };
}
