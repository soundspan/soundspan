/** Tells which releases the library has, whatever id its album row carries. */
import type { Prisma } from "@prisma/client";
import {
    normalizeAlbumTitle,
    stripAlbumEdition,
} from "../../utils/artistNormalization";
import { prisma } from "../../utils/db";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_BROWSE_WHERE,
} from "../../utils/librarySorting";
import { rgMbidKind } from "../../utils/musicIds";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";

/** The identity of a release. */
export interface ReleaseIdentity {
    rgMbid: string;
    title: string;
    artistName: string;
}

const IN_LIBRARY = {
    location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
    tracks: { some: { removedAt: null, ...TRACK_BROWSE_WHERE } },
} satisfies Prisma.AlbumWhereInput;

const HAS_SYNTHETIC_ID = {
    OR: ["temp-", "remote:", "federation:"].map((prefix) => ({
        rgMbid: { startsWith: prefix },
    })),
} satisfies Prisma.AlbumWhereInput;

function nameKey(artistName: string, title: string): string {
    const album = normalizeAlbumTitle(stripAlbumEdition(title));
    return `${artistKey(artistName) ?? ""}\0${album}`;
}

/**
 * Release-group ids among `releases` that the library or a peer has. An album
 * without a MusicBrainz id counts when its artist and title match. A real id
 * decides alone, because a single often shares its title with the album.
 */
export async function findOwnedReleases(
    releases: readonly ReleaseIdentity[],
): Promise<Set<string>> {
    if (releases.length === 0) return new Set();
    const rgMbids = releases.map(({ rgMbid }) => rgMbid);
    const artists = releases.flatMap(
        ({ artistName }) => artistKey(artistName) ?? [],
    );
    const albums = await prisma.album.findMany({
        where: {
            AND: [
                IN_LIBRARY,
                {
                    OR: [
                        { rgMbid: { in: rgMbids } },
                        { matchedRgMbid: { in: rgMbids } },
                        {
                            AND: [
                                HAS_SYNTHETIC_ID,
                                { artist: { normalizedName: { in: artists } } },
                            ],
                        },
                    ],
                },
            ],
        },
        select: {
            rgMbid: true,
            matchedRgMbid: true,
            title: true,
            artist: { select: { name: true } },
        },
    });
    const ids = new Set(
        albums.flatMap((album) => [album.rgMbid, album.matchedRgMbid]),
    );
    const names = new Set(
        albums
            .filter(({ rgMbid }) => rgMbidKind(rgMbid) !== "musicbrainz")
            .map((album) => nameKey(album.artist.name, album.title)),
    );
    return new Set(
        releases
            .filter(
                (release) =>
                    ids.has(release.rgMbid) ||
                    names.has(nameKey(release.artistName, release.title)),
            )
            .map(({ rgMbid }) => rgMbid),
    );
}
