import { z } from "zod";

/** A missing login denies access. A changed connection requires a fresh request. */
export class TidalBrowseSessionError extends Error {
    constructor(readonly status: 403 | 409) {
        super(
            status === 403
                ? "TIDAL credentials not authenticated"
                : "TIDAL session changed",
        );
        this.name = "TidalBrowseSessionError";
    }
}

// Match tidal_serializers.py. The wire object uses subtitle on shelf entries and
// subTitle on mixes. Strip unrecognized provider fields before caching or replying.
const titled = z.object({
    title: z.string(),
    thumbnailUrl: z.string().nullable(),
});
const item = titled.extend({
    type: z.string(),
    playlistId: z.string().optional(),
    mixId: z.string().optional(),
    albumId: z.string().optional(),
    subtitle: z.string().optional(),
});
const group = z.object({
    name: z.string(),
    path: z.string(),
    hasPlaylists: z.boolean(),
    imageUrl: z.string().nullable(),
});
const mix = titled.extend({ mixId: z.string(), subTitle: z.string() });
const playlist = titled.extend({
    playlistId: z.string(),
    numTracks: z.number().int().nonnegative(),
});
const track = titled.extend({
    trackId: z.number().int().positive(),
    artist: z.string(),
    artists: z.array(z.string()),
    album: z.string(),
    duration: z.number().nonnegative(),
    isrc: z.string().nullable(),
});
const trackList = titled.extend({
    id: z.string(),
    trackCount: z.number().int().nonnegative(),
    tracks: z.array(track),
    subTitle: z.string().optional(),
});

/** Wire and cache contracts for authenticated TIDAL browse reads. */
export const tidalBrowseResponses = {
    shelves: z.object({
        shelves: z.array(
            z.object({ title: z.string(), contents: z.array(item) }),
        ),
    }),
    genres: z.object({ genres: z.array(group) }),
    moods: z.object({ moods: z.array(group) }),
    mixes: z.object({ mixes: z.array(mix) }),
    playlists: z.object({ playlists: z.array(playlist) }),
    trackList,
};

/** The API adds its own source label after reading the validated result. */
export type TidalBrowseResult = z.output<
    (typeof tidalBrowseResponses)[keyof typeof tidalBrowseResponses]
>;
