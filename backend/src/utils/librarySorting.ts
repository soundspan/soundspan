import type { Prisma } from "@prisma/client";

/** Album locations that existed before metadata-only catalog rows were added. */
export const LIBRARY_SURFACE_ALBUM_LOCATIONS = [
    "LIBRARY",
    "DISCOVER",
    "REMOTE",
    "FEDERATED",
] as const;

/** Rejects CATALOG and future album locations from library-facing responses. */
export function isLibrarySurfaceAlbumLocation(
    location: unknown,
): location is (typeof LIBRARY_SURFACE_ALBUM_LOCATIONS)[number] {
    return (
        typeof location === "string" &&
        LIBRARY_SURFACE_ALBUM_LOCATIONS.some(
            (allowedLocation) => allowedLocation === location,
        )
    );
}

/** Shared predicate for user-facing reads of tracks that still exist. */
export const TRACK_VISIBLE_WHERE = {
    removedAt: null,
    album: {
        location: { in: [...LIBRARY_SURFACE_ALBUM_LOCATIONS] },
    },
} satisfies Prisma.TrackWhereInput;

/** Shared predicate for tracks physically owned by this soundspan instance. */
/**
 * Local tracks that still exist on disk — the enrichment-eligible set.
 * Soft-removed tracks have no file, so counting or resetting them inflates
 * pending/failed totals and blocks completion.
 */
export const ENRICHABLE_TRACK_WHERE = {
    origin: "LOCAL",
    removedAt: null,
} satisfies Prisma.TrackWhereInput;

export const LOCAL_TRACK_WHERE = {
    origin: "LOCAL",
} satisfies Prisma.TrackWhereInput;

/** Origin values accepted by browse and search read surfaces. */
export const LIBRARY_ORIGIN_VALUES = ["all", "local", "peers"] as const;
export type LibraryOriginFilter = (typeof LIBRARY_ORIGIN_VALUES)[number];

/** Origin values accepted only by the three Library browse list endpoints. */
export const LIBRARY_BROWSE_ORIGIN_VALUES = [
    "all",
    "local",
    "peers",
    "remote",
] as const;
/** Library list origin, including the authenticated user's remote library. */
export type LibraryBrowseOrigin = (typeof LIBRARY_BROWSE_ORIGIN_VALUES)[number];

/** Parses a Library list origin without changing other read surfaces. */
export function parseLibraryBrowseOrigin(
    value: unknown,
): LibraryBrowseOrigin | null {
    if (value === undefined) return "all";
    return typeof value === "string" &&
        LIBRARY_BROWSE_ORIGIN_VALUES.includes(value as LibraryBrowseOrigin)
        ? (value as LibraryBrowseOrigin)
        : null;
}

/**
 * Builds browse visibility for one origin. Federated rows linked to a local
 * duplicate stay materialized for fallback streaming but never render twice.
 */
export function trackBrowseWhere(
    origin: LibraryOriginFilter = "all",
): Prisma.TrackWhereInput {
    if (origin === "local") return { ...LOCAL_TRACK_WHERE };
    const visibleFederated = {
        origin: "FEDERATED" as const,
        OR: [
            { dedupOfTrackId: null },
            { federationPeer: { showDedupedCopies: true } },
            { dedupOfTrack: { removedAt: { not: null } } },
        ],
    } satisfies Prisma.TrackWhereInput;
    if (origin === "peers") {
        return visibleFederated;
    }
    return {
        OR: [{ ...LOCAL_TRACK_WHERE }, visibleFederated],
    };
}

/** Shared origin and dedup predicate that composes with caller-owned `OR` arms. */
export const TRACK_BROWSE_WHERE = {
    AND: [trackBrowseWhere()],
} satisfies Prisma.TrackWhereInput;

/**
 * Peers that can stream now: the checks of
 * `routes/library/federationStreamPeer.ts`. `gt: ""` rejects both a missing
 * and an empty value.
 */
export const STREAMABLE_PEER_WHERE = {
    outboundStatus: "ACTIVE",
    baseUrl: { gt: "" },
    outboundToken: { gt: "" },
} satisfies Prisma.FederationPeerWhereInput;

/**
 * Tracks this server can stream right now: local files, and peer tracks whose
 * peer passes the same checks as `routes/library/federationStreamPeer.ts`.
 * Combine it with the visibility predicates. An offline peer is temporary, so
 * browse surfaces keep its tracks.
 */
export function trackPlayableNowWhere(
    federationEnabled: boolean,
): Prisma.TrackWhereInput {
    if (!federationEnabled) return { ...LOCAL_TRACK_WHERE };
    return {
        OR: [
            { ...LOCAL_TRACK_WHERE },
            {
                origin: "FEDERATED",
                remoteId: { not: null },
                federationPeer: { is: { ...STREAMABLE_PEER_WHERE } },
            },
        ],
    };
}

/** Supported artist-list sort expressions keyed by the public query value. */
export const ARTIST_SORT_MAP: Record<
    string,
    Prisma.ArtistOrderByWithRelationInput
> = {
    name: { name: "asc" as const },
    "name-desc": { name: "desc" as const },
    tracks: { totalTrackCount: "desc" as const },
};

/** Supported album-list sort expressions keyed by the public query value. */
export const ALBUM_SORT_MAP: Record<
    string,
    Prisma.AlbumOrderByWithRelationInput
> = {
    name: { title: "asc" as const },
    "name-desc": { title: "desc" as const },
    recent: { year: "desc" as const },
};

/** Supported track-list sort expressions keyed by the public query value. */
export const TRACK_SORT_MAP: Record<
    string,
    Prisma.TrackOrderByWithRelationInput
> = {
    name: { title: "asc" as const },
    "name-desc": { title: "desc" as const },
};
