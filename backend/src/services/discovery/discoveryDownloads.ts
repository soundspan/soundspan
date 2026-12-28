/**
 * Tells music that Discover Weekly downloaded from music that it only
 * recommends. Both have a DiscoveryAlbum row, and a recommendation can name an
 * album that the library already has.
 */
import type { Prisma } from "@prisma/client";
import { extractPrimaryArtist } from "../../utils/artistNormalization";
import { prisma } from "../../utils/db";
import { asPlainObject } from "../../utils/plainObject";

/** Only a download has a Lidarr album. A recommendation never has one. */
export const DOWNLOADED_DISCOVERY_ALBUM_WHERE = {
    lidarrAlbumId: { not: null },
} satisfies Prisma.DiscoveryAlbumWhereInput;

const DISCOVERY_FOLDERS = ["discovery/", "discover/"] as const;

/** Songs that lie in a discovery folder of the music directory. */
export const DISCOVERY_FOLDER_TRACK_WHERE = {
    OR: DISCOVERY_FOLDERS.map((folder) => ({
        filePath: { startsWith: folder, mode: "insensitive" as const },
    })),
} satisfies Prisma.TrackWhereInput;

/** Tags and path of a scanned file. */
export interface ScannedRelease {
    artistName: string;
    albumTitle: string;
    /** MusicBrainz release group from the tags. It is proof on its own. */
    albumMbid?: string;
    relativePath: string;
}

/** Fields of a discovery download job that identify its release. */
export interface DiscoveryDownloadJob {
    targetMbid: string;
    metadata: unknown;
}

/** Whether a path relative to the music directory is in a discovery folder. */
export function isDiscoveryPath(relativePath: string): boolean {
    const path = relativePath.toLowerCase().replace(/\\/g, "/");
    return DISCOVERY_FOLDERS.some((folder) => path.startsWith(folder));
}

/** Evens out differences between file tags and stored names. */
export function normalizeDiscoveryName(name: string): string {
    return name
        .toLowerCase()
        .trim()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "") // Diacritics (café → cafe)
        .replace(/[\u2018\u2019´`]/g, "'")
        .replace(/[\u201c\u201d\u201e]/g, '"')
        .replace(/[–—−]/g, "-")
        .replace(/\s+/g, " ")
        .replace(/[^\p{L}\p{N}_\s'"-]/gu, "");
}

function folderNames(relativePath: string): string[] {
    return relativePath
        .split(/[\\/]/)
        .slice(0, -1)
        .filter((name) => name !== "");
}

/**
 * Names that can prove the artist. A guest on a downloaded album has another
 * artist tag, but the file is still in the folder of the album artist.
 */
function artistCredits({ artistName, relativePath }: ScannedRelease): string[] {
    return [
        artistName,
        extractPrimaryArtist(artistName),
        ...folderNames(relativePath),
    ];
}

function overlap(left: string, right: string): boolean {
    if (left === "" || right === "") return false;
    return left.includes(right) || right.includes(left);
}

/**
 * Whether a discovery download job fetched this release. The title can be an
 * edition of the requested one ("Album" and "Album (Deluxe)").
 */
export function matchesDiscoveryJob(
    release: ScannedRelease,
    jobs: ReadonlyArray<DiscoveryDownloadJob>,
): boolean {
    const title = normalizeDiscoveryName(release.albumTitle);
    const tagged = [
        release.artistName,
        extractPrimaryArtist(release.artistName),
    ].map(normalizeDiscoveryName);
    const credited = new Set(
        artistCredits(release).map(normalizeDiscoveryName),
    );
    return jobs.some(({ targetMbid, metadata }) => {
        if (release.albumMbid === targetMbid) return true;
        const { artistName, albumTitle } = asPlainObject(metadata);
        if (typeof artistName !== "string" || typeof albumTitle !== "string")
            return false;
        const jobArtist = normalizeDiscoveryName(artistName);
        const jobTitle = normalizeDiscoveryName(albumTitle);
        if (!overlap(title, jobTitle) || jobArtist === "") return false;
        return (
            tagged.some((artist) => overlap(artist, jobArtist)) ||
            (title === jobTitle && credited.has(jobArtist))
        );
    });
}

async function isDownloadedAlbum(release: ScannedRelease): Promise<boolean> {
    const album = await prisma.discoveryAlbum.findFirst({
        where: {
            ...DOWNLOADED_DISCOVERY_ALBUM_WHERE,
            status: { in: ["ACTIVE", "LIKED"] },
            OR: [
                ...(release.albumMbid ? [{ rgMbid: release.albumMbid }] : []),
                {
                    albumTitle: {
                        equals: release.albumTitle,
                        mode: "insensitive",
                    },
                    OR: [...new Set(artistCredits(release))].map((name) => ({
                        artistName: {
                            equals: name,
                            mode: "insensitive" as const,
                        },
                    })),
                },
            ],
        },
        select: { id: true },
    });
    return album !== null;
}

/**
 * Lidarr can deliver another album than the requested one. So all music of an
 * artist counts while the library has nothing else by this artist.
 */
async function isDownloadOnlyArtist(artistName: string): Promise<boolean> {
    const name = { equals: artistName, mode: "insensitive" as const };
    const download = await prisma.discoveryAlbum.findFirst({
        where: {
            ...DOWNLOADED_DISCOVERY_ALBUM_WHERE,
            artistName: name,
            status: { in: ["ACTIVE", "LIKED", "DELETED"] },
        },
        select: { id: true },
    });
    if (!download) return false;
    const libraryAlbum = await prisma.album.findFirst({
        where: { artist: { name }, location: "LIBRARY" },
        select: { id: true },
    });
    return libraryAlbum === null;
}

/** Whether Discover Weekly downloaded a scanned release. */
export async function isDiscoveryDownload(
    release: ScannedRelease,
    jobs: ReadonlyArray<DiscoveryDownloadJob>,
): Promise<boolean> {
    if (!release.artistName || !release.albumTitle) return false;
    return (
        matchesDiscoveryJob(release, jobs) ||
        (await isDownloadedAlbum(release)) ||
        (await isDownloadOnlyArtist(release.artistName))
    );
}
