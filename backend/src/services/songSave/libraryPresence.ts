/** Look for a provider song among the local files of the library. */
import type { Prisma } from "@prisma/client";
import {
    artistNames,
    normalizeArtistName,
} from "../../utils/artistNormalization";
import { prisma } from "../../utils/db";
import {
    type LibrarySong,
    matchLibrarySongs,
    type SongIdentity,
    titleNames,
} from "./songMatching";

const MAX_CANDIDATES = 2_000;
const SONG_SELECT = {
    id: true,
    title: true,
    duration: true,
    filePath: true,
    album: { select: { title: true, artist: { select: { name: true } } } },
} satisfies Prisma.TrackSelect;
const LIBRARY_TRACK: Prisma.TrackWhereInput = {
    origin: "LOCAL",
    removedAt: null,
    filePath: { not: null },
    album: { location: "LIBRARY" },
};

/** A provider song with the keys that link it to library tracks directly. */
export interface ProviderSong extends SongIdentity {
    /** Row id in the provider's own track table. Null when the row is gone. */
    row: { trackTidalId: string } | { trackYtMusicId: string } | null;
    isrc: string | null;
}

/** What the library holds of one song. */
export type LibraryPresence =
    | { kind: "absent" }
    | { kind: "one"; track: LibrarySong }
    /** Several tracks, or too many candidates to be sure. */
    | { kind: "present" };

type SongRow = Prisma.TrackGetPayload<{ select: typeof SONG_SELECT }>;

function toLibrarySong(row: SongRow): LibrarySong[] {
    if (row.filePath === null) return [];
    return [
        {
            id: row.id,
            title: row.title,
            duration: row.duration,
            filePath: row.filePath,
            albumTitle: row.album.title,
            artistName: row.album.artist.name,
        },
    ];
}

function linkedTracks(song: ProviderSong): Prisma.TrackWhereInput[] {
    const isrc = song.isrc?.trim();
    return [
        ...(song.row
            ? [{ mappings: { some: { stale: false, ...song.row } } }]
            : []),
        ...(isrc
            ? [{ isrc: { equals: isrc, mode: "insensitive" as const } }]
            : []),
    ];
}

function namedTracks(song: ProviderSong): Prisma.TrackWhereInput[] {
    const artists = artistNames(song.artist);
    return [
        {
            album: {
                artist: {
                    OR: [
                        { name: { in: artists, mode: "insensitive" } },
                        {
                            normalizedName: {
                                in: artists.map(normalizeArtistName),
                            },
                        },
                    ],
                },
            },
        },
        { title: { in: titleNames(song.title), mode: "insensitive" } },
    ];
}

async function findSongs(where: Prisma.TrackWhereInput[]) {
    if (where.length === 0) return [];
    return prisma.track.findMany({
        where: { AND: [LIBRARY_TRACK, { OR: where }] },
        select: SONG_SELECT,
        orderBy: { id: "asc" },
        take: MAX_CANDIDATES + 1,
    });
}

/**
 * Check whether the library has a song under any album and in any quality.
 * When the candidates exceed the bound, the song counts as present.
 */
export async function findLibraryPresence(
    song: ProviderSong,
): Promise<LibraryPresence> {
    const [linked, named] = await Promise.all([
        findSongs(linkedTracks(song)),
        findSongs(namedTracks(song)),
    ]);
    if (linked.length > MAX_CANDIDATES || named.length > MAX_CANDIDATES)
        return { kind: "present" };
    const linkedSongs = linked.flatMap(toLibrarySong);
    const namedSongs = named.flatMap(toLibrarySong);
    const ids = matchLibrarySongs(song, namedSongs);
    for (const { id } of linkedSongs) ids.add(id);
    if (ids.size === 0) return { kind: "absent" };
    if (ids.size > 1) return { kind: "present" };
    const track = [...linkedSongs, ...namedSongs].find(({ id }) => ids.has(id));
    return track ? { kind: "one", track } : { kind: "present" };
}
