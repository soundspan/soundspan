import { useEffect, useState, type MouseEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useDownloadActions } from "@/features/artist/hooks/useDownloadActions";
import {
    openRequestRgMbids,
    useCreateMusicRequest,
    useMyOpenMusicRequests,
    useRequestsGate,
} from "@/hooks/useMusicRequests";
import type { ReleaseItem } from "@/lib/api/recommendations";
import { useDownloadContext } from "@/lib/download-context";
import {
    describeRequestSubmitError,
    describeSubmittedRequest,
    formatRequestDate,
} from "@/lib/musicRequests";
import { queryKeys } from "@/lib/queryKeys";

/** The one action that a release card offers. */
export type ReleaseAction =
    "owned" | "upcoming" | "download" | "request" | "requested" | null;

/** What the viewer can do with releases. */
export interface ReleaseAcquisition {
    actionOf: (release: ReleaseItem) => ReleaseAction;
    isDownloading: (release: ReleaseItem) => boolean;
    isRequesting: (release: ReleaseItem) => boolean;
    download: (release: ReleaseItem, event: MouseEvent) => void;
    request: (release: ReleaseItem) => void;
}

function useReleaseRequests() {
    const { requestsEnabled } = useRequestsGate();
    const mine = useMyOpenMusicRequests(requestsEnabled);
    const { mutateAsync } = useCreateMusicRequest();
    // Several requests can run at once, so every card has its own state.
    const [running, setRunning] = useState<readonly string[]>([]);
    const open = openRequestRgMbids(mine.data);
    const request = async (release: ReleaseItem) => {
        const { title, artistName, artistMbid, albumMbid } = release;
        setRunning((ids) => [...ids, albumMbid]);
        try {
            const request = await mutateAsync({
                artistName,
                albumTitle: title,
                rgMbid: albumMbid,
                ...(artistMbid ? { artistMbid } : {}),
            });
            toast.success(describeSubmittedRequest(title, request));
        } catch (error) {
            toast.error(describeRequestSubmitError(error, formatRequestDate));
        } finally {
            setRunning((ids) => ids.filter((id) => id !== albumMbid));
        }
    };
    return {
        requestsEnabled,
        request,
        isRequested: ({ albumMbid }: ReleaseItem) =>
            open.has(albumMbid.toLowerCase()),
        isRequesting: ({ albumMbid }: ReleaseItem) =>
            running.includes(albumMbid),
    };
}

/** Tell which releases were just downloaded, and refresh the lists for them. */
function useFinishedDownloads(): (release: ReleaseItem) => boolean {
    const client = useQueryClient();
    const { recentDownloads } = useDownloadContext().downloadStatus;
    const finished = recentDownloads
        .filter(({ status }) => status === "completed")
        .map(({ targetMbid }) => targetMbid.toLowerCase());
    const signature = finished.sort().join();
    useEffect(() => {
        if (!signature) return;
        void client.invalidateQueries({ queryKey: queryKeys.releaseLists() });
    }, [client, signature]);
    return ({ albumMbid }) => finished.includes(albumMbid.toLowerCase());
}

/** Download for admins, request for everyone else. */
export function useReleaseAcquisition(): ReleaseAcquisition {
    const { downloadsEnabled, isPendingByMbid } = useDownloadContext();
    const { downloadAlbum } = useDownloadActions();
    const requests = useReleaseRequests();
    const isFinished = useFinishedDownloads();
    const actionOf = (release: ReleaseItem): ReleaseAction => {
        if (release.inLibrary || isFinished(release)) return "owned";
        if (release.status === "upcoming") return "upcoming";
        if (downloadsEnabled) return "download";
        if (!requests.requestsEnabled) return null;
        return requests.isRequested(release) ? "requested" : "request";
    };
    return {
        actionOf,
        isDownloading: ({ albumMbid }) => isPendingByMbid(albumMbid),
        isRequesting: requests.isRequesting,
        download: ({ albumMbid, title, artistName }, event) =>
            void downloadAlbum(
                { id: albumMbid, title, rgMbid: albumMbid },
                artistName,
                event,
            ),
        request: (release) => void requests.request(release),
    };
}
