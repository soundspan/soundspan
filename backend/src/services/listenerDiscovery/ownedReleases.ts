/** Tells which releases the library has, whatever id its album row carries. */
import type { Prisma } from "@prisma/client";
import { normalizeAlbumTitle } from "../../utils/artistNormalization";
import { chunkArray } from "../../utils/async";
import { prisma } from "../../utils/db";
import {
    LIBRARY_SURFACE_ALBUM_LOCATIONS,
    TRACK_BROWSE_WHERE,
} from "../../utils/librarySorting";
import { decodeFederationIdentity } from "../../utils/federationDedup";
import { isRealArtistMbid, isValidMbid } from "../../utils/musicIds";
import { stripDelimitedSegments } from "../../utils/stripDelimitedSegments";
import { artistKey } from "../listenerTaste/tasteProfilePolicy";

/** The identity of a release. */
export interface ReleaseIdentity {
    rgMbid: string;
    title: string;
    artistName: string;
    /** Every credited artist that the source names. */
    artistMbids: string[];
    /** Album, EP or Single. Null when the source does not say. */
    primaryType: string | null;
}

const IN_LIBRARY = {
    location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
    tracks: { some: { removedAt: null, ...TRACK_BROWSE_WHERE } },
} satisfies Prisma.AlbumWhereInput;

/** The federation jobs serve no more peers either. */
const MAX_PEERS = 500;
const IDENTITIES_PER_QUERY = 5_000;

const HAS_SYNTHETIC_ID = {
    OR: ["temp-", "remote:", "federation:"].map((prefix) => ({
        rgMbid: { startsWith: prefix },
    })),
} satisfies Prisma.AlbumWhereInput;

/** Words that name another package of the same recording. */
const EDITION =
    /\b(?:deluxe|expanded|anniversary|bonus|special|limited|collector'?s?|platinum|remaster(?:ed)?|edition|explicit|clean)\b/i;
/** Words that name another recording, also inside an edition. */
const OTHER_RECORDING =
    /\b(?:live|acoustic|unplugged|instrumental|demos?|remix(?:es|ed)?)\b/i;

const isEdition = (segment: string): boolean =>
    EDITION.test(segment) && !OTHER_RECORDING.test(segment);

/**
 * Compare titles without a named edition. A new recording, such as a live album
 * or `Fearless (Taylor's Version)`, is another release.
 */
function titleKey(title: string): string {
    const withoutParentheses = stripDelimitedSegments(
        title,
        "(",
        ")",
        isEdition,
        " ",
    );
    return normalizeAlbumTitle(
        stripDelimitedSegments(withoutParentheses, "[", "]", isEdition, " "),
    ).replace(/\s+/g, " ");
}

type AlbumRow = {
    rgMbid: string;
    matchedRgMbid: string | null;
    title: string;
    primaryType: string;
    artist: { name: string; mbid: string };
};

/** Compare artists by MusicBrainz id, or by name when a side has no real id. */
function isSameArtist(
    { artist }: AlbumRow,
    { artistName, artistMbids }: ReleaseIdentity,
): boolean {
    const mbid = decodeFederationIdentity(artist.mbid).toLowerCase();
    if (artistMbids.length > 0 && isRealArtistMbid(mbid)) {
        return artistMbids.includes(mbid);
    }
    return artistKey(artist.name) === artistKey(artistName);
}

/**
 * Tell whether an untagged album of the same title can be the release. Files
 * often name no type, so `Album` can be anything. Other types must match.
 */
function canBe(album: AlbumRow, release: ReleaseIdentity): boolean {
    const { primaryType } = release;
    const isOtherType = primaryType && primaryType !== album.primaryType;
    if (isOtherType && album.primaryType !== "Album") return false;
    return isSameArtist(album, release);
}

/** File tags can write an id in upper case, and the database compares exactly. */
const inBothCases = (ids: readonly string[]): string[] => [
    ...new Set(ids.flatMap((id) => [id, id.toUpperCase()])),
];

/**
 * Albums of peers that carry one of the ids in the encoded form, which
 * `decodeFederationIdentity` reads. Their artist can have another name here.
 */
async function findEncodedAlbums(rgMbids: readonly string[]) {
    const peers = await prisma.federationPeer.findMany({
        select: { id: true },
        take: MAX_PEERS,
    });
    const encoded = rgMbids.map((id) => Buffer.from(id).toString("base64url"));
    const identities = peers.flatMap(({ id }) =>
        encoded.map((value) => `federation:${id}:${value}`),
    );
    const found: string[] = [];
    for (const batch of chunkArray(identities, IDENTITIES_PER_QUERY)) {
        const rows = await prisma.album.findMany({
            where: { rgMbid: { in: batch } },
            select: { id: true },
        });
        found.push(...rows.map(({ id }) => id));
    }
    return found;
}

/** Library albums that share an id or an artist with one of the releases. */
async function loadCandidates(
    releases: readonly ReleaseIdentity[],
): Promise<AlbumRow[]> {
    const rgMbids = inBothCases(releases.map(({ rgMbid }) => rgMbid));
    const artistMbids = inBothCases(
        releases.flatMap((release) => release.artistMbids),
    );
    const names = releases.flatMap(
        ({ artistName }) => artistKey(artistName) ?? [],
    );
    const isCredited = [
        { normalizedName: { in: [...new Set(names)] } },
        { mbid: { in: artistMbids } },
    ];
    const isUntagged = {
        AND: [HAS_SYNTHETIC_ID, { artist: { OR: isCredited } }],
    };
    return prisma.album.findMany({
        where: {
            AND: [
                IN_LIBRARY,
                {
                    OR: [
                        { rgMbid: { in: rgMbids } },
                        { matchedRgMbid: { in: rgMbids } },
                        { id: { in: await findEncodedAlbums(rgMbids) } },
                        isUntagged,
                    ],
                },
            ],
        },
        select: {
            rgMbid: true,
            matchedRgMbid: true,
            title: true,
            primaryType: true,
            artist: { select: { name: true, mbid: true } },
        },
    });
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
    const ids = new Set<string | undefined>();
    const untagged = new Map<string, AlbumRow[]>();
    for (const album of await loadCandidates(releases)) {
        // An album of a peer can carry the real id in an encoded form.
        const rgMbid = decodeFederationIdentity(album.rgMbid);
        ids.add(rgMbid.toLowerCase());
        ids.add(album.matchedRgMbid?.toLowerCase());
        if (isValidMbid(rgMbid)) continue;
        const key = titleKey(album.title);
        untagged.set(key, [...(untagged.get(key) ?? []), album]);
    }
    const hasByName = (release: ReleaseIdentity) =>
        (untagged.get(titleKey(release.title)) ?? []).some((album) =>
            canBe(album, release),
        );
    return new Set(
        releases
            .filter((release) => ids.has(release.rgMbid) || hasByName(release))
            .map(({ rgMbid }) => rgMbid),
    );
}
