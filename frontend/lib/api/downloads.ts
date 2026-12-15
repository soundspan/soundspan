import type { AlbumRelease } from "../api";
import { type ApiClientConstructor, type ApiData } from "./core";

/** Server guidance for one active library job. Omission disables stop on older servers. */
export type DownloadCancelAction =
    | "cancel"
    | "shared"
    | "lidarr"
    | "unavailable"
    | "pending"
    | "retry"
    | "finished";

function downloadActionId(id: string): string {
    if (
        typeof id !== "string" ||
        !/^[a-zA-Z0-9_-]{1,256}$/.test(id) ||
        id.toLowerCase() === "clear-all"
    ) {
        throw new Error("Invalid download ID");
    }
    return encodeURIComponent(id);
}

/** Add downloads-domain operations to an API client base class. */
export function WithDownloads<TBase extends ApiClientConstructor>(Base: TBase) {
    abstract class DownloadsApi extends Base {
        async downloadAlbum(
            artistName: string,
            albumTitle: string,
            rgMbid?: string,
            downloadType: "library" | "discovery" = "library",
        ) {
            return this.request<ApiData>("/downloads", {
                method: "POST",
                body: JSON.stringify({
                    type: "album",
                    subject: `${artistName} - ${albumTitle}`,
                    mbid: rgMbid,
                    artistName,
                    albumTitle,
                    downloadType,
                }),
            });
        }

        async downloadArtist(
            artistName: string,
            mbid: string,
            downloadType: "library" | "discovery" = "library",
        ) {
            return this.request<ApiData>("/downloads", {
                method: "POST",
                body: JSON.stringify({
                    type: "artist",
                    subject: artistName,
                    mbid,
                    downloadType,
                }),
            });
        }

        async getDownloadStatus(id: string) {
            return this.request<ApiData>(`/downloads/${id}`);
        }

        async getDownloads(limit?: number, includeDiscovery: boolean = false) {
            const params = new URLSearchParams();
            if (limit) params.set("limit", String(limit));
            params.set("includeDiscovery", String(includeDiscovery));
            const query = params.toString() ? `?${params.toString()}` : "";
            return this.request<ApiData[]>(`/downloads${query}`);
        }

        async getDownloadAvailability() {
            return this.request<{
                enabled: boolean;
                lidarr: boolean;
                soulseek: boolean;
                tidal: boolean;
                youtube: boolean;
            }>("/downloads/availability");
        }

        /**
         * Queue one TIDAL song for download into the library. Admin only.
         * The library scan that follows the download brings the file in.
         */
        async downloadTidalTrack(tidalTrackId: number) {
            return this.request<{
                tidalTrackId: number;
                status: "queued" | "already-queued";
            }>("/downloads/tidal-track", {
                method: "POST",
                body: JSON.stringify({ tidalTrackId }),
            });
        }

        /** Request cancellation. Only an explicit cancelled status confirms the stop. */
        async deleteDownload(id: string) {
            return this.request<{
                success: boolean;
                deleted: false;
                status: "cancelled" | "pending";
            }>(`/downloads/${downloadActionId(id)}`, {
                method: "DELETE",
            });
        }

        async getAlbumReleases(
            albumMbid: string,
            artistName: string,
            albumTitle: string,
        ): Promise<{
            albumMbid: string;
            lidarrAlbumId: number;
            releases: AlbumRelease[];
            total: number;
        }> {
            const params = new URLSearchParams({ artistName, albumTitle });
            return this.request(
                `/downloads/releases/${albumMbid}?${params.toString()}`,
            );
        }

        async grabRelease(options: {
            guid: string;
            indexerId: number;
            albumMbid: string;
            lidarrAlbumId: number;
            artistName: string;
            albumTitle: string;
            title: string;
        }): Promise<{
            success: boolean;
            jobId: string;
            message: string;
            duplicate?: boolean;
        }> {
            return this.request("/downloads/grab", {
                method: "POST",
                body: JSON.stringify(options),
            });
        }

        async getActiveDownloads(): Promise<
            Array<{
                id: string;
                cancelAction?: DownloadCancelAction;
                subject: string;
                type: string;
                status: string;
                createdAt: string;
                error?: string;
            }>
        > {
            return this.get("/notifications/downloads/active");
        }

        async getDownloadHistory(): Promise<
            Array<{
                id: string;
                subject: string;
                type: string;
                status: string;
                error?: string;
                createdAt: string;
                completedAt?: string;
            }>
        > {
            return this.get("/notifications/downloads/history");
        }

        async clearDownloadFromHistory(
            id: string,
        ): Promise<{ success: boolean }> {
            return this.post(
                `/notifications/downloads/${downloadActionId(id)}/clear`,
            );
        }

        async clearAllDownloadHistory(): Promise<{ success: boolean }> {
            return this.post("/notifications/downloads/clear-all");
        }

        async retryFailedDownload(
            id: string,
        ): Promise<{ success: boolean; newJobId?: string }> {
            return this.post(`/notifications/downloads/${id}/retry`);
        }
    }
    return DownloadsApi;
}
