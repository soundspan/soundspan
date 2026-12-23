import type { Prisma } from "@prisma/client";
import { isLibrarySurfaceAlbumLocation } from "../../utils/librarySorting";
import { playTrackKey } from "../playTrackKey";
import type { GoneTrackTally } from "./playTallies";
import type {
    PlaySource,
    RecordingCopy,
    UnplayableReason,
} from "./recordingCopy";

/** Library columns that grouping, coverage and ranking need. */
export const LIBRARY_COPY_SELECT = {
    id: true,
    title: true,
    origin: true,
    removedAt: true,
    recordingMbid: true,
    audioHash: true,
    dedupOfTrackId: true,
    dedupOfTrack: { select: { removedAt: true } },
    federationPeer: {
        select: { outboundStatus: true, showDedupedCopies: true },
    },
    album: {
        select: {
            id: true,
            title: true,
            coverUrl: true,
            location: true,
            artist: { select: { id: true, name: true } },
        },
    },
} satisfies Prisma.TrackSelect;

type LibraryRow = Prisma.TrackGetPayload<{
    select: typeof LIBRARY_COPY_SELECT;
}>;

/** Provider metadata that TIDAL and YouTube Music rows share. */
export interface ProviderRow {
    title: string;
    artist: string;
    album: string;
}

const NO_IDENTITY = {
    recordingMbid: null,
    audioHash: null,
    dedupOfKey: null,
    library: null,
} as const;

const libraryKey = (trackId: string) =>
    playTrackKey({ source: "local", trackId });

function libraryUnplayableReason(
    row: LibraryRow,
    isVisible: boolean,
): UnplayableReason | null {
    if (!isVisible) return "track_removed";
    const isOffline =
        row.origin === "FEDERATED" &&
        row.federationPeer?.outboundStatus !== "ACTIVE";
    return isOffline ? "peer_offline" : null;
}

/** Describes a library track. Removed tracks keep their names but no links. */
export function toLibraryCopy(row: LibraryRow): RecordingCopy {
    const { album } = row;
    const isVisible =
        row.removedAt === null && isLibrarySurfaceAlbumLocation(album.location);
    const isDeduplicated =
        row.origin === "FEDERATED" &&
        row.dedupOfTrack !== null &&
        row.dedupOfTrack.removedAt === null &&
        row.federationPeer?.showDedupedCopies !== true;
    return {
        key: libraryKey(row.id),
        source: row.origin === "FEDERATED" ? "peer" : "local",
        isStored: true,
        title: row.title,
        artist: {
            id: isVisible ? album.artist.id : null,
            name: album.artist.name,
        },
        album: {
            id: isVisible ? album.id : null,
            title: album.title,
            coverArt: album.coverUrl,
        },
        unplayableReason: libraryUnplayableReason(row, isVisible),
        recordingMbid: row.recordingMbid,
        audioHash: row.audioHash,
        dedupOfKey: row.dedupOfTrackId ? libraryKey(row.dedupOfTrackId) : null,
        library: { isVisible, isDeduplicated },
    };
}

/** Describes a stored provider track. */
export function toProviderCopy(
    key: string,
    source: "tidal" | "youtube",
    row: ProviderRow,
): RecordingCopy {
    return {
        ...NO_IDENTITY,
        key,
        source,
        isStored: true,
        title: row.title,
        artist: { id: null, name: row.artist },
        album: { id: null, title: row.album, coverArt: null },
        unplayableReason: null,
    };
}

/** The source of a play whose track row is gone. */
export function goneSource({
    source,
}: Pick<GoneTrackTally, "source">): PlaySource {
    if (source === "TIDAL") return "tidal";
    return source === "YOUTUBE_MUSIC" ? "youtube" : "unknown";
}

/** Describes a deleted track from the metadata its plays recorded. */
export function toGoneCopy(key: string, tally: GoneTrackTally): RecordingCopy {
    const { title, artist, album } = tally;
    return {
        ...NO_IDENTITY,
        key,
        source: goneSource(tally),
        isStored: false,
        title,
        artist: artist ? { id: null, name: artist } : null,
        album: album ? { id: null, title: album, coverArt: null } : null,
        unplayableReason: "recording_deleted",
    };
}
