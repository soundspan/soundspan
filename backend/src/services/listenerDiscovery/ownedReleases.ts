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
    /** Album, EP or Single. Null when the source does not say. */
    primaryType: string | null;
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

type AlbumRow = {
    rgMbid: string;
    title: string;
    primaryType: string;
    artist: { name: string };
};

/**
 * Tell whether an untagged album of the same name can be the release. Files
 * often name no type, so `Album` can be anything. A single or EP is no album.
 */
function canBe(album: AlbumRow, release: ReleaseIdentity): boolean {
    return album.primaryType === "Album" || release.primaryType !== "Album";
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
            primaryType: true,
            artist: { select: { name: true } },
        },
    });
    const ids = new Set(
        albums.flatMap((album) => [album.rgMbid, album.matchedRgMbid]),
    );
    const untagged = new Map<string, AlbumRow[]>();
    for (const album of albums) {
        if (rgMbidKind(album.rgMbid) === "musicbrainz") continue;
        const key = nameKey(album.artist.name, album.title);
        untagged.set(key, [...(untagged.get(key) ?? []), album]);
    }
    const hasByName = (release: ReleaseIdentity) =>
        (untagged.get(nameKey(release.artistName, release.title)) ?? []).some(
            (album) => canBe(album, release),
        );
    return new Set(
        releases
            .filter((release) => ids.has(release.rgMbid) || hasByName(release))
            .map(({ rgMbid }) => rgMbid),
    );
}
