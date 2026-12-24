import type {
    RemoteTrackAcquisition,
    RemoteTrackAcquisitionPolicy,
} from "@/features/library/remoteTrackAcquisition";
import type { SearchProviderMatch } from "@/lib/searchMatchStore";
import type { DiscoverResult } from "./types";

/** A download of one song from a streaming service. */
export type SongDownload = Extract<
    RemoteTrackAcquisition,
    { kind: "download-tidal" | "download-youtube" }
>;

/** How this viewer brings an external album into the library. Null means not at all. */
export function albumAcquisitionKind(
    policy: RemoteTrackAcquisitionPolicy,
): "download-album" | "request-album" | null {
    if (policy.downloadsEnabled) return "download-album";
    return policy.requestsEnabled ? "request-album" : null;
}

/**
 * Pick the single-song download for a viewer who may start one. TIDAL comes
 * first, because its files can be lossless. A text match counts only when it is
 * surely the same recording, because a wrong file would stay in the library.
 */
export function songDownload(
    track: DiscoverResult,
    match: SearchProviderMatch | null,
    policy: RemoteTrackAcquisitionPolicy,
): SongDownload | null {
    const sure = match?.isSameRecording ? match : null;
    const tidalTrackId = track.tidalTrackId ?? sure?.tidalTrackId;
    if (policy.tidalDownloadsEnabled && tidalTrackId)
        return { kind: "download-tidal", tidalTrackId, title: track.name };
    const videoId = track.youtubeVideoId ?? sure?.youtubeVideoId;
    if (policy.downloadsEnabled && videoId)
        return { kind: "download-youtube", videoId, title: track.name };
    return null;
}
