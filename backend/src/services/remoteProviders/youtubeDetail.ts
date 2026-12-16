import { z } from "zod";

/** Keep album and artist identifiers opaque, but require one encodable path segment. */
export const youtubeCatalogId = z
    .string()
    .min(1)
    .refine(
        (id) =>
            id.trim() === id &&
            id !== "." &&
            id !== ".." &&
            !/[\\/\p{Cc}\p{Cs}]/u.test(id),
    );

const text = z.string().nullish();
const count = z.number().int().nonnegative();
const thumbnails = z.array(
    z.object({
        url: z.string().min(1),
        width: count.nullish(),
        height: count.nullish(),
    }),
);
const albumSummary = z.object({
    browseId: text,
    title: text,
    year: text,
    type: text,
    thumbnails,
});
const recording = {
    videoId: text,
    title: text,
    artist: text,
    duration: text,
};
const artists = z.array(z.string().nullable());
const album = albumSummary.extend({
    browseId: z.string(),
    artist: text,
    artists: artists.optional(),
    trackCount: count.nullish(),
    duration: text,
    coverUrl: text,
    description: text,
    tracks: z.array(
        z.object({
            ...recording,
            artists,
            trackNumber: count.nullish(),
            duration_seconds: count.nullish(),
            isExplicit: z.boolean().nullish(),
            likeStatus: text,
        }),
    ),
});
const artist = z.object({
    channelId: z.string(),
    name: text,
    description: text,
    thumbnails,
    subscribers: text,
    albums: z.array(albumSummary),
    songs: z.array(z.object({ ...recording, album: text })),
});
const song = z.object({
    videoId: z.string(),
    title: text,
    artist: text,
    album: text,
    duration: count,
    thumbnails,
    isOwner: z.boolean().nullish(),
    viewCount: z.union([z.string(), count]).nullish(),
});

/** Preserve unavailable tracks and their positions without passing through extra provider fields. */
export function readYouTubeAlbum(id: string, value: unknown) {
    const parsed = album.safeParse(value);
    if (!parsed.success || parsed.data.browseId !== id)
        throw new Error("Invalid YouTube Music album");
    return parsed.data;
}

/** Return the requested artist and the sidecar's album and song summaries. */
export function readYouTubeArtist(id: string, value: unknown) {
    const parsed = artist.safeParse(value);
    if (!parsed.success || parsed.data.channelId !== id)
        throw new Error("Invalid YouTube Music artist");
    return parsed.data;
}

/** Reject unrelated recordings before playback or metadata repair uses them. */
export function readYouTubeSong(id: string, value: unknown) {
    const parsed = song.safeParse(value);
    if (!parsed.success || parsed.data.videoId !== id)
        throw new Error("Invalid YouTube Music song");
    return parsed.data;
}
