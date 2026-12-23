import type { DeviceQuality, SavedFile } from "./types";

/** A playable copy on this device. */
export interface DeviceSource {
    url: string;
    mimeType: string;
    /** Howler needs a format, because an object URL has no extension. */
    format: string | undefined;
}

/** Answer that the player gets without waiting. */
export type DeviceSourceLookup =
    | { status: "ready"; source: DeviceSource }
    /** Saved, but its URL must be created first. */
    | { status: "pending" }
    | { status: "none" };

/**
 * Uses of a URL. "current" and "next" are chosen by the player. "loaded" and
 * "preloaded" follow the audio engine, which can still hold an older track.
 */
export type UrlHolder = "current" | "next" | "loaded" | "preloaded";

interface FileUrlDependencies {
    /** Saved files of the open account. */
    listFiles(): readonly SavedFile[];
    readFile(file: SavedFile): Promise<Blob | null>;
    onMissing(file: SavedFile): void;
    createUrl(blob: Blob): string;
    revokeUrl(url: string): void;
}

const QUALITY_ORDER: readonly DeviceQuality[] = [
    "original",
    "high",
    "medium",
    "low",
];

const FORMATS: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/flac": "flac",
    "audio/mp4": "mp4",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/wav": "wav",
};

/** Finds the best saved copy of a track. */
export function findPlayableFile(
    files: readonly SavedFile[],
    trackId: string,
): SavedFile | null {
    const copies = files.filter(
        (file) => file.trackId === trackId && !file.isMissing,
    );
    copies.sort(
        (a, b) =>
            QUALITY_ORDER.indexOf(a.quality) - QUALITY_ORDER.indexOf(b.quality),
    );
    return copies[0] ?? null;
}

/**
 * Creates and revokes every object URL of saved music. Load and preload of a
 * track get the same URL, because the engines match preloads by URL. A URL
 * lives until no holder needs it.
 */
export class DeviceFileUrls {
    private readonly sources = new Map<
        string,
        { fileId: string; source: DeviceSource }
    >();
    /** Copies that failed. Storage learns about them later. */
    private readonly broken = new Set<string>();
    private readonly pending = new Map<string, Promise<DeviceSource | null>>();
    private readonly holders = new Map<UrlHolder, string>();
    /** Changes on close, so that a late read cannot serve another account. */
    private generation = 0;

    constructor(private readonly deps: FileUrlDependencies) {}

    lookup(trackId: string): DeviceSourceLookup {
        const known = this.findSource(trackId);
        if (known) return { status: "ready", source: known };
        return this.findFile(trackId)
            ? { status: "pending" }
            : { status: "none" };
    }

    private findSource(trackId: string): DeviceSource | null {
        const entry = this.sources.get(trackId);
        return entry && !this.broken.has(entry.fileId) ? entry.source : null;
    }

    private findFile(trackId: string): SavedFile | null {
        const usable = this.deps
            .listFiles()
            .filter((file) => !this.broken.has(file.fileId));
        return findPlayableFile(usable, trackId);
    }

    /**
     * Creates the URL of a held track. Null means that the device has no
     * usable copy, or that nobody needs the track any more.
     */
    async prepare(trackId: string): Promise<DeviceSource | null> {
        const known = this.findSource(trackId);
        if (known) return known;
        const running = this.pending.get(trackId);
        if (running) return running;
        const created = this.create(trackId).finally(() => {
            if (this.pending.get(trackId) === created) {
                this.pending.delete(trackId);
            }
        });
        this.pending.set(trackId, created);
        return created;
    }

    private async create(trackId: string): Promise<DeviceSource | null> {
        const file = this.findFile(trackId);
        if (!file) return null;
        const { generation } = this;
        const blob = await this.deps.readFile(file).catch(() => null);
        if (generation !== this.generation) return null;
        if (!blob) {
            this.markBroken(file);
            return null;
        }
        if (!this.isHeld(trackId)) return null;
        const source = {
            url: this.deps.createUrl(blob),
            mimeType: file.mimeType,
            format: FORMATS[file.mimeType],
        };
        this.sources.set(trackId, { fileId: file.fileId, source });
        return source;
    }

    private markBroken(file: SavedFile): void {
        this.broken.add(file.fileId);
        this.deps.onMissing(file);
    }

    private isHeld(trackId: string): boolean {
        return [...this.holders.values()].includes(trackId);
    }

    /** Names the track that a holder needs, and frees what nobody needs. */
    hold(holder: UrlHolder, trackId: string | null): void {
        if (trackId === null) this.holders.delete(holder);
        else this.holders.set(holder, trackId);
        this.releaseUnused();
    }

    private releaseUnused(): void {
        for (const [trackId, { source }] of this.sources) {
            if (this.isHeld(trackId)) continue;
            this.sources.delete(trackId);
            this.deps.revokeUrl(source.url);
        }
    }

    /**
     * Reports a copy that the engine could not play. True when it was one.
     * Its URL stays valid until the engine loads another source.
     */
    reject(trackId: string): boolean {
        const file = this.findSource(trackId) && this.findFile(trackId);
        if (!file) return false;
        this.markBroken(file);
        return true;
    }

    /** Revokes everything when the account closes. */
    close(): void {
        this.generation += 1;
        this.holders.clear();
        this.pending.clear();
        this.broken.clear();
        this.releaseUnused();
    }
}
