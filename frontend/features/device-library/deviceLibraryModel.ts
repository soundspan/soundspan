import type { Track } from "@/lib/audio-state-context";
import type { SaveOutcome } from "@/lib/deviceLibrary/library";
import type { UnsupportedReason } from "@/lib/deviceLibrary/support";
import { canSaveTrack, sumBytes } from "@/lib/deviceLibrary/transferPolicy";
import type {
    DeviceQuality,
    DeviceTransfer,
    SavedFile,
    TransferFailureReason,
} from "@/lib/deviceLibrary/types";
import { formatBytes } from "@/features/library-health/format";

const GIB = 1024 ** 3;

export const QUALITY_LABELS: Record<DeviceQuality, string> = {
    original: "Original",
    high: "High (320 kbps)",
    medium: "Medium (192 kbps)",
    low: "Low (128 kbps)",
};

/** Budgets that the page offers, in bytes. */
export const BUDGET_OPTIONS = [1, 2, 5, 10, 20, 50, 100].map(
    (gib) => gib * GIB,
);

export const UNSUPPORTED_MESSAGES: Record<UnsupportedReason, string> = {
    insecure:
        "Saving music needs a secure address. Open soundspan over HTTPS, or ask your administrator to set up HTTPS.",
    noStorage:
        "This browser does not offer storage for music. Private windows often turn it off.",
    noServiceWorker:
        "This browser cannot open soundspan without a connection. Private windows often turn this off.",
    noVerification: "This browser cannot check saved files for errors.",
};

export const FAILURE_MESSAGES: Record<TransferFailureReason, string> = {
    budget: "Stopped: the budget for this device is full",
    space: "Stopped: this device has no free space",
    network: "Paused: the server cannot be reached",
    unavailable: "Failed: the server does not have this file",
    corrupt: "Failed: the file arrived damaged",
    storage: "Stopped: the browser could not store the file",
    session: "Stopped: sign in again to continue",
};

/** Saved tracks of one album, in album order. */
export interface SavedAlbum {
    key: string;
    title: string;
    artist: string;
    coverId: string | null;
    files: SavedFile[];
    byteLength: number;
}

function compareInAlbum(a: SavedFile, b: SavedFile): number {
    const last = Number.MAX_SAFE_INTEGER;
    return (
        (a.albumOrder ?? last) - (b.albumOrder ?? last) || a.savedAt - b.savedAt
    );
}

function toAlbumKey({ album }: Track): string {
    return album.id ?? `title:${album.title}`;
}

/** Tracks of an album that are saved or still on their way. */
export function tracksOfAlbum(
    album: Pick<SavedAlbum, "key" | "files">,
    transfers: readonly DeviceTransfer[],
): string[] {
    const waiting = transfers.filter(
        ({ track }) => toAlbumKey(track) === album.key,
    );
    return [...album.files, ...waiting].map(({ trackId }) => trackId);
}

/** Groups saved files by album. The album saved last comes first. */
export function groupSavedAlbums(files: readonly SavedFile[]): SavedAlbum[] {
    const groups = new Map<string, SavedFile[]>();
    for (const file of files) {
        const key = toAlbumKey(file.track);
        groups.set(key, [...(groups.get(key) ?? []), file]);
    }
    const newest = (group: SavedFile[]) =>
        Math.max(...group.map((file) => file.savedAt));
    return [...groups.entries()]
        .sort(([, a], [, b]) => newest(b) - newest(a))
        .map(([key, group]) => {
            const [{ track }] = group;
            return {
                key,
                title: track.album.title,
                artist: track.artist.name,
                coverId: track.album.coverArt ?? null,
                files: group.sort(compareInAlbum),
                byteLength: sumBytes(group),
            };
        });
}

/** Tracks that can play from this device. */
export function playableTracks(files: readonly SavedFile[]): Track[] {
    return files.filter((file) => !file.isMissing).map((file) => file.track);
}

/** Names a problem of a saved file, or null when it plays normally. */
export function describeFileProblem(file: SavedFile): string | null {
    if (file.isMissing) return "Missing: the browser deleted this file";
    if (file.libraryStatus === "changed") {
        return "The library has a different version";
    }
    if (file.libraryStatus === "removed") {
        return "No longer in the library";
    }
    return null;
}

/** Progress of a set of tracks on this device. */
export type SaveProgress =
    | { status: "unavailable" }
    | { status: "none" }
    | { status: "partial"; saved: number; total: number }
    | { status: "saving"; saved: number; total: number }
    | { status: "saved"; total: number };

/** Summarizes how much of an album is on this device. */
export function summarizeSaveProgress(
    tracks: readonly Track[],
    files: readonly SavedFile[],
    transfers: readonly DeviceTransfer[],
): SaveProgress {
    const ids = new Set(tracks.filter(canSaveTrack).map((track) => track.id));
    const total = ids.size;
    if (total === 0) return { status: "unavailable" };
    const savedIds = new Set(
        files
            .filter((file) => ids.has(file.trackId) && !file.isMissing)
            .map((file) => file.trackId),
    );
    const saved = savedIds.size;
    const isSaving = transfers.some(
        ({ trackId, failure }) => ids.has(trackId) && failure === null,
    );
    if (isSaving) return { status: "saving", saved, total };
    if (saved === 0) return { status: "none" };
    return saved === total
        ? { status: "saved", total }
        : { status: "partial", saved, total };
}

/** Message for the listener after a request to save music. */
export function describeSaveOutcome(outcome: SaveOutcome): {
    kind: "success" | "info" | "error";
    message: string;
} {
    switch (outcome.status) {
        case "queued":
            return {
                kind: "success",
                message:
                    outcome.count === 1
                        ? "Saving 1 track to this device. Keep soundspan open."
                        : `Saving ${outcome.count} tracks to this device. Keep soundspan open.`,
            };
        case "nothingToSave":
            return {
                kind: "info",
                message: "This music is already on this device",
            };
        case "overBudget":
            return {
                kind: "error",
                message: `This needs about ${formatBytes(outcome.neededBytes)}, and ${formatBytes(outcome.availableBytes)} of your budget is left. Remove music or raise the budget.`,
            };
        case "closed":
            return {
                kind: "error",
                message: "Saved music is not available right now",
            };
    }
}
