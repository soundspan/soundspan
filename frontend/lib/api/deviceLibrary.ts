import type {
    DeviceFileDescription,
    DeviceQuality,
    LibraryStatus,
} from "../deviceLibrary/types";
import type { ApiClientConstructor } from "./core";

/** Longer than the frontend proxy waits, so its 504 arrives first. */
const PREPARE_TIMEOUT_MS = 30_000;
/** One part has at most 4 MiB. This allows about 300 kbit/s. */
const PART_TIMEOUT_MS = 120_000;
const QUALITIES: readonly DeviceQuality[] = [
    "original",
    "high",
    "medium",
    "low",
];

const isCount = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Checks the description, because the device allocates storage from it. */
function readFileDescription(
    value: unknown,
    trackId: string,
): DeviceFileDescription {
    const file = value as Partial<DeviceFileDescription> | null;
    if (
        !file ||
        file.trackId !== trackId ||
        typeof file.version !== "string" ||
        typeof file.mimeType !== "string" ||
        !QUALITIES.includes(file.quality as DeviceQuality) ||
        !isCount(file.byteLength) ||
        !isCount(file.partSize) ||
        file.partCount !== Math.ceil(file.byteLength / file.partSize)
    ) {
        throw new Error("Invalid file description");
    }
    return file as DeviceFileDescription;
}

/** Add device-library operations to an API client base class. */
export function WithDeviceLibrary<TBase extends ApiClientConstructor>(
    Base: TBase,
) {
    abstract class DeviceLibraryApi extends Base {
        /** Names the server that saved music belongs to. */
        getServerIdentity(): { origin: string; apiBase: string } {
            return {
                origin: window.location.origin,
                apiBase: this.getBaseUrl(),
            };
        }

        /** Resolve or encode a track for saving on this device. */
        async prepareDeviceFile(
            trackId: string,
            quality: DeviceQuality,
            signal: AbortSignal,
        ): Promise<DeviceFileDescription> {
            const file = await this.request<unknown>(
                `/offline/tracks/${encodeURIComponent(trackId)}/prepare`,
                {
                    method: "POST",
                    body: JSON.stringify({ quality }),
                    timeoutMs: PREPARE_TIMEOUT_MS,
                    signal,
                },
            );
            return readFileDescription(file, trackId);
        }

        /** Read one part with the digest that the server computed for it. */
        async getDeviceFilePart(
            file: DeviceFileDescription,
            index: number,
            signal: AbortSignal,
        ): Promise<{ bytes: ArrayBuffer; sha256: string | null }> {
            const query = new URLSearchParams({
                quality: file.quality,
                version: file.version,
            });
            const id = encodeURIComponent(file.trackId);
            return this.request(
                `/offline/tracks/${id}/parts/${index}?${query}`,
                {
                    timeoutMs: PART_TIMEOUT_MS,
                    signal,
                    readBody: async (response) => ({
                        bytes: await response.arrayBuffer(),
                        sha256: response.headers.get("X-Content-SHA256"),
                    }),
                },
            );
        }

        /** Read cover art from a URL of this server that holds no token. */
        async getDeviceArtwork(
            coverUrl: string,
            signal: AbortSignal,
        ): Promise<Blob> {
            const prefix = `${this.getBaseUrl()}/api/`;
            if (!coverUrl.startsWith(prefix)) {
                throw new Error("Artwork is not served by this server");
            }
            return this.request(coverUrl.slice(prefix.length - 1), {
                signal,
                cache: "no-store",
                readBody: (response) => response.blob(),
            });
        }

        /** Compare saved files with the library, in request order. */
        async reconcileDeviceFiles(
            tracks: ReadonlyArray<{
                trackId: string;
                version: string;
                quality: DeviceQuality;
            }>,
        ): Promise<LibraryStatus[]> {
            const { tracks: results } = await this.request<{
                tracks: { trackId: string; status: LibraryStatus }[];
            }>("/offline/reconcile", {
                method: "POST",
                body: JSON.stringify({ tracks }),
            });
            const matches = results.every(
                (row, at) => row.trackId === tracks[at]?.trackId,
            );
            if (results.length !== tracks.length || !matches) {
                throw new Error("Invalid reconcile response");
            }
            return results.map((row) => row.status);
        }
    }
    return DeviceLibraryApi;
}
