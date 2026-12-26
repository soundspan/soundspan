import { normalizeArtistName } from "../../utils/artistNormalization";
import { ACTIVE_DOWNLOAD_JOB_STATUSES } from "../downloadJobStatus";
import { discoverWeeklyPrisma } from "./state";

/** An artist as Lidarr or a download job names it. */
interface ArtistIdentity {
    mbid: string;
    name?: string;
}

/**
 * Whether the library holds music of an artist that does not stem from Discover
 * Weekly. Lidarr must keep managing such an artist. The name counts too, because library artists can
 * lack the MusicBrainz id that Lidarr uses.
 */
export async function hasLibraryMusic({
    mbid,
    name,
}: ArtistIdentity): Promise<boolean> {
    const artist = await discoverWeeklyPrisma.artist.findFirst({
        where: {
            AND: [
                {
                    OR: [
                        { mbid },
                        ...(name
                            ? [{ normalizedName: normalizeArtistName(name) }]
                            : []),
                    ],
                },
                {
                    OR: [
                        { albums: { some: { location: "LIBRARY" } } },
                        { ownedAlbums: { some: { source: "native_scan" } } },
                    ],
                },
            ],
        },
        select: { id: true },
    });
    return artist !== null;
}

/** Whether a download outside the batch still waits for or loads the artist. */
export async function isDownloadingElsewhere(
    batchId: string,
    artistMbid: string,
): Promise<boolean> {
    const job = await discoverWeeklyPrisma.downloadJob.findFirst({
        where: {
            // Downloads that a user started have no batch.
            OR: [
                { discoveryBatchId: null },
                { discoveryBatchId: { not: batchId } },
            ],
            status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
            metadata: { path: ["artistMbid"], equals: artistMbid },
        },
        select: { id: true },
    });
    return job !== null;
}
