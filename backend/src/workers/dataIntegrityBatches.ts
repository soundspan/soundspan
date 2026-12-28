import { asPlainObject } from "../utils/plainObject";

/**
 * Artists and releases that Discover Weekly downloads. An album title is no
 * marker, because many artists have a "Greatest Hits" or a "Live".
 */
export interface DiscoveryMarkers {
    artistNames: Set<string>;
    artistMbids: Set<string>;
    releaseMbids: Set<string>;
    maxEntries: number;
}

export interface AlbumCandidate {
    id: string;
    rgMbid: string;
    title: string;
    artistId: string;
    artist: { name: string; mbid: string | null };
}

interface DiscoveryReference {
    catalogAlbumId: string | null;
    rgMbid: string;
    albumTitle: string;
    artistName: string;
}

function normalize(value: string): string {
    return value.toLowerCase().trim();
}

function totalMarkerEntries(markers: DiscoveryMarkers): number {
    return (
        markers.artistNames.size +
        markers.artistMbids.size +
        markers.releaseMbids.size
    );
}

function assertMarkerBound(markers: DiscoveryMarkers): void {
    if (totalMarkerEntries(markers) > markers.maxEntries) {
        throw new Error("Data integrity discovery marker bound exceeded");
    }
}

/** Creates bounded marker sets used across cursor-paginated scans. */
export function createDiscoveryMarkers(maxEntries: number): DiscoveryMarkers {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
        throw new Error("maxEntries must be a positive integer");
    }
    return {
        artistNames: new Set(),
        artistMbids: new Set(),
        releaseMbids: new Set(),
        maxEntries,
    };
}

function addMarkerValues(
    markers: DiscoveryMarkers,
    artistName?: string,
    artistMbid?: string | null,
): void {
    if (artistName) markers.artistNames.add(normalize(artistName));
    if (artistMbid) markers.artistMbids.add(artistMbid);
    assertMarkerBound(markers);
}

/** Adds selected discovery-download metadata to the bounded marker sets. */
export function addDownloadJobMarkers(
    markers: DiscoveryMarkers,
    jobs: ReadonlyArray<{ targetMbid: string; metadata: unknown }>,
): void {
    for (const job of jobs) {
        const { artistName, artistMbid } = asPlainObject(job.metadata);
        markers.releaseMbids.add(job.targetMbid);
        addMarkerValues(
            markers,
            typeof artistName === "string" ? artistName : undefined,
            typeof artistMbid === "string" ? artistMbid : undefined,
        );
    }
}

/** Adds the artists of downloaded discovery albums to the marker sets. */
export function addDiscoveryAlbumMarkers(
    markers: DiscoveryMarkers,
    albums: ReadonlyArray<{
        artistName: string;
        artistMbid: string | null;
    }>,
): void {
    for (const album of albums) {
        addMarkerValues(markers, album.artistName, album.artistMbid);
    }
}

function matchesDiscovery(
    album: AlbumCandidate,
    markers: DiscoveryMarkers,
): boolean {
    return (
        markers.releaseMbids.has(album.rgMbid) ||
        markers.artistNames.has(normalize(album.artist.name)) ||
        (album.artist.mbid !== null &&
            markers.artistMbids.has(album.artist.mbid))
    );
}

/** Selects discovery matches that have no protected ownership or liked state. */
export function findMislocatedAlbums(
    albums: ReadonlyArray<AlbumCandidate>,
    markers: DiscoveryMarkers,
    protectedArtistIds: ReadonlySet<string>,
    likedArtistMbids: ReadonlySet<string>,
): AlbumCandidate[] {
    return albums.filter(
        (album) =>
            matchesDiscovery(album, markers) &&
            !protectedArtistIds.has(album.artistId) &&
            (album.artist.mbid === null ||
                !likedArtistMbids.has(album.artist.mbid)),
    );
}

function titleArtistKey(title: string, artist: string): string {
    return `${normalize(artist)}|${normalize(title)}`;
}

/**
 * Selects DISCOVER albums that Discover Weekly did not download: they have no
 * downloaded discovery album, and no recent job downloads them or their artist.
 */
export function findReleasableAlbums(
    albums: ReadonlyArray<AlbumCandidate>,
    downloads: ReadonlyArray<DiscoveryReference>,
    jobMarkers: DiscoveryMarkers,
): AlbumCandidate[] {
    const linkedIds = new Set(downloads.map((row) => row.catalogAlbumId));
    const mbids = new Set(downloads.map((row) => row.rgMbid));
    const titles = new Set(
        downloads.map((row) => titleArtistKey(row.albumTitle, row.artistName)),
    );
    return albums.filter(
        (album) =>
            !linkedIds.has(album.id) &&
            !mbids.has(album.rgMbid) &&
            !titles.has(titleArtistKey(album.title, album.artist.name)) &&
            !matchesDiscovery(album, jobMarkers),
    );
}
