import type { DeviceStorage } from "./storage";
import type { SavedFile } from "./types";

/** Work that saves covers. */
export interface ArtworkDependencies {
    storage: DeviceStorage;
    fetchArtwork(coverId: string, signal: AbortSignal): Promise<Blob>;
    /** False while a request could leave its credentials in a cache. */
    canFetchArtwork(): Promise<boolean>;
    onArtworkFailure(): void;
}

interface ArtworkRequest {
    scope: string;
    files: readonly SavedFile[];
    signal: AbortSignal;
    onSaved(): void;
}

/**
 * Saves the covers of saved music next to the transfers. Covers are optional,
 * so music never waits for them, and a later call fetches what is missing.
 */
export class ArtworkFiller {
    private next: ArtworkRequest | null = null;
    private isRunning = false;

    constructor(private readonly deps: ArtworkDependencies) {}

    /** Starts a pass. A call during a pass replaces the one that follows. */
    async fill(request: ArtworkRequest): Promise<void> {
        this.next = request;
        if (this.isRunning) return;
        this.isRunning = true;
        try {
            while (this.next) {
                const current: ArtworkRequest = this.next;
                this.next = null;
                await this.fillOnce(current).catch(() => {
                    if (!current.signal.aborted) this.deps.onArtworkFailure();
                });
            }
        } finally {
            this.isRunning = false;
        }
    }

    private async fillOnce(request: ArtworkRequest): Promise<void> {
        const missing = await this.findMissing(request);
        if (missing.length === 0 || !(await this.deps.canFetchArtwork())) {
            return;
        }
        let saved = 0;
        for (const coverId of missing) {
            if (request.signal.aborted) return;
            if (await this.saveCover(request, coverId)) saved += 1;
        }
        if (saved > 0 && !request.signal.aborted) request.onSaved();
    }

    private async findMissing({
        scope,
        files,
    }: ArtworkRequest): Promise<string[]> {
        const covers = new Set(files.map(({ track }) => track.album.coverArt));
        const missing: string[] = [];
        for (const coverId of covers) {
            if (!coverId) continue;
            const isSaved = await this.deps.storage.hasArtwork(scope, coverId);
            if (!isSaved) missing.push(coverId);
        }
        return missing;
    }

    private async saveCover(
        { scope, signal }: ArtworkRequest,
        coverId: string,
    ): Promise<boolean> {
        const { fetchArtwork, storage, onArtworkFailure } = this.deps;
        try {
            const image = await fetchArtwork(coverId, signal);
            // The account can close, and lose its records, during the request.
            signal.throwIfAborted();
            await storage.putArtwork(scope, coverId, image);
            return true;
        } catch {
            if (!signal.aborted) onArtworkFailure();
            return false;
        }
    }
}
