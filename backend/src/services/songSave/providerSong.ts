import type { TrackTidal, TrackYtMusic } from "@prisma/client";
import { knownName } from "../songDownload/songNames";
import type { ProviderSong } from "./libraryPresence";

type TidalFields = Pick<
    TrackTidal,
    "id" | "title" | "artist" | "album" | "duration" | "isrc"
>;
type YoutubeFields = Pick<
    TrackYtMusic,
    "id" | "title" | "artist" | "album" | "duration"
>;

function readNames(row: YoutubeFields) {
    const title = knownName(row.title);
    const artist = knownName(row.artist);
    if (!title || !artist) return null;
    return {
        title,
        artist,
        album: knownName(row.album) ?? null,
        duration: row.duration > 0 ? row.duration : null,
    };
}

/** Describe a stored TIDAL track. Null without a real title and artist. */
export function toTidalSong(row: TidalFields): ProviderSong | null {
    const names = readNames(row);
    return names && { ...names, isrc: row.isrc, row: { trackTidalId: row.id } };
}

/** Describe a stored YouTube Music track. Null without a real title and artist. */
export function toYoutubeSong(row: YoutubeFields): ProviderSong | null {
    const names = readNames(row);
    return names && { ...names, isrc: null, row: { trackYtMusicId: row.id } };
}
