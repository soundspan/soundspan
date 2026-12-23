import { QUALITY_KBPS } from "./transferPolicy";
import type { DeviceQuality, SavedFile } from "./types";

/** A playable copy on this device. */
export interface DeviceSource {
    url: string;
    mimeType: string;
    /** Howler needs a format, because an object URL has no extension. */
    format: string | undefined;
    /** Null when the length of the track is unknown. */
    bitrateKbps: number | null;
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

/** An encoded copy has the rate of its preset. An original has its average. */
function estimateBitrateKbps({
    quality,
    byteLength,
    track,
}: SavedFile): number | null {
    if (quality !== "original") return QUALITY_KBPS[quality];
    const seconds = track.duration;
    return seconds > 0 ? Math.round((byteLength * 8) / seconds / 1000) : null;
}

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

interface Holding {
    trackId: string;
    /** The copy that the engine got. Null for a stream or an open choice. */
    fileId: string | null;
}

/**
 * Creates and revokes every object URL of saved music. Load and preload of a
 * track get the same URL, because the engines match preloads by URL.
 *
 * A URL lives until no holder needs its track. That is longer than it can be
 * chosen: the engine may finish a copy that was removed or replaced, but a new
 * selection gets only what the list of saved files names now.
 */
export class DeviceFileUrls {
    /** By file id, because two versions of a track can live for a while. */
    private readonly sources = new Map<
        string,
        { trackId: string; source: DeviceSource }
    >();
    /** Copies that failed. Storage learns about them later. */
    private readonly broken = new Set<string>();
    private readonly pending = new Map<string, Promise<DeviceSource | null>>();
    private readonly holders = new Map<UrlHolder, Holding>();
    /** Changes on close, so that a late read cannot serve another account. */
    private generation = 0;

    constructor(private readonly deps: FileUrlDependencies) {}

    lookup(trackId: string): DeviceSourceLookup {
        const file = this.findFile(trackId);
        if (!file) return { status: "none" };
        const known = this.sources.get(file.fileId);
        return known
            ? { status: "ready", source: known.source }
            : { status: "pending" };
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
        const file = this.findFile(trackId);
        if (!file) return null;
        const { fileId } = file;
        const known = this.sources.get(fileId);
        if (known) return known.source;
        const running = this.pending.get(fileId);
        if (running) return running;
        const created = this.create(file).finally(() => {
            if (this.pending.get(fileId) === created) {
                this.pending.delete(fileId);
            }
        });
        this.pending.set(fileId, created);
        return created;
    }

    private async create(file: SavedFile): Promise<DeviceSource | null> {
        const { generation } = this;
        const { trackId, fileId } = file;
        const blob = await this.deps.readFile(file).catch(() => null);
        if (generation !== this.generation) return null;
        // The file can be removed or replaced during the read.
        const isListed = this.deps
            .listFiles()
            .some((listed) => listed.fileId === fileId);
        if (!isListed) return null;
        if (!blob) {
            this.markBroken(file);
            return null;
        }
        if (!this.isHeld(trackId)) return null;
        const source = {
            url: this.deps.createUrl(blob),
            mimeType: file.mimeType,
            format: FORMATS[file.mimeType],
            bitrateKbps: estimateBitrateKbps(file),
        };
        this.sources.set(fileId, { trackId, source });
        return source;
    }

    private markBroken(file: SavedFile): void {
        this.broken.add(file.fileId);
        this.deps.onMissing(file);
    }

    private isHeld(trackId: string): boolean {
        return [...this.holders.values()].some(
            (holding) => holding.trackId === trackId,
        );
    }

    /** Names the track that a holder needs, and frees what nobody needs. */
    hold(holder: UrlHolder, trackId: string | null): void {
        if (trackId === null) this.holders.delete(holder);
        else {
            const file = this.findFile(trackId);
            const fileId =
                file && this.sources.has(file.fileId) ? file.fileId : null;
            this.holders.set(holder, { trackId, fileId });
        }
        this.releaseUnused();
    }

    private releaseUnused(): void {
        for (const [fileId, { trackId, source }] of this.sources) {
            if (this.isHeld(trackId)) continue;
            this.sources.delete(fileId);
            this.deps.revokeUrl(source.url);
        }
    }

    /**
     * Reports that the engine could not play its source. True when that was a
     * copy. Its URL stays valid until the engine loads another source.
     */
    reject(trackId: string): boolean {
        const loaded = this.holders.get("loaded");
        const fileId = loaded?.trackId === trackId ? loaded.fileId : null;
        if (!fileId || this.broken.has(fileId)) return false;
        const file = this.deps
            .listFiles()
            .find((listed) => listed.fileId === fileId);
        // A removed or replaced copy needs no repair in the list.
        if (file) this.markBroken(file);
        else this.broken.add(fileId);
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
