import type { Track } from "@/lib/audio-state-context";
import { ArtworkFiller, type ArtworkDependencies } from "./artworkFiller";
import {
    estimateAddedBytes,
    selectTracksToSave,
    stopsQueue,
    sumBytes,
    toFailureReason,
    withoutTrack,
} from "./transferPolicy";
import { transferTrack, type TransferDependencies } from "./transferRunner";
import {
    DeviceStorageFullError,
    TransferRemovedError,
    type DeviceStorage,
} from "./storage";
import type {
    DeviceFileKey,
    DeviceProfile,
    DeviceQuality,
    DeviceTransfer,
    LibraryStatus,
    SavedFile,
    TransferFailureReason,
} from "./types";

/** Most files that one comparison with the server can name. */
const RECONCILE_BATCH = 500;

/** Bytes of the transfer that runs in this tab. */
export interface ActiveTransfer {
    key: string;
    receivedBytes: number;
    totalBytes: number;
}

/** Everything that the device library shows. */
export interface DeviceLibraryState {
    phase: "closed" | "opening" | "ready" | "failed";
    scope: string | null;
    /** Names the stored account. Null until its profile was read. */
    profileId: string | null;
    files: readonly SavedFile[];
    transfers: readonly DeviceTransfer[];
    active: ActiveTransfer | null;
    settings: { budgetBytes: number; quality: DeviceQuality } | null;
    /** Null until the browser answered. */
    isPersistent: boolean | null;
    space: { usageBytes: number; quotaBytes: number } | null;
    /** Grows when covers were saved. */
    artworkVersion: number;
}

export interface SaveOptions {
    /** Defaults to the quality in the device settings. */
    quality?: DeviceQuality;
    /** Order of each track id in its album. */
    albumOrder?: ReadonlyMap<string, number>;
}

/** Result of a request to save tracks. */
export type SaveOutcome =
    | { status: "queued"; count: number }
    | { status: "nothingToSave" }
    | { status: "overBudget"; neededBytes: number; availableBytes: number }
    | { status: "closed" };

type TransferWork = Pick<
    TransferDependencies,
    "api" | "digest" | "createId" | "now" | "wait"
>;

export interface DeviceLibraryDependencies
    extends TransferWork, ArtworkDependencies {
    storage: DeviceStorage;
    isServerUnreachable(): boolean;
    /** Runs work while no other tab of the scope transfers. */
    withTransferLock(
        scope: string,
        signal: AbortSignal,
        work: () => Promise<void>,
    ): Promise<void>;
    readSpace(): Promise<DeviceLibraryState["space"]>;
    isPersistent(): Promise<boolean>;
    requestPersistence(): Promise<boolean>;
    reconcile(files: readonly SavedFile[]): Promise<LibraryStatus[]>;
    /** Tells other tabs that stored records changed. */
    announceChange(): void;
    onFailure(operation: string, reason: string): void;
}

/** How long a request waits for the account's music to open. */
const OPEN_WAIT_MS = 10_000;

const CLOSED: DeviceLibraryState = {
    phase: "closed",
    scope: null,
    profileId: null,
    files: [],
    transfers: [],
    active: null,
    settings: null,
    isPersistent: null,
    space: null,
    artworkVersion: 0,
};

/** Text form of a key, for lists and comparisons. */
export function toKeyText({ scope, trackId, quality }: DeviceFileKey): string {
    return JSON.stringify([scope, trackId, quality]);
}

/** Owns the saved music of the open account and runs its transfers. */
export class DeviceLibrary {
    private state = CLOSED;
    private readonly listeners = new Set<() => void>();
    /** Ends all work of the open account. */
    private session: AbortController | null = null;
    private running: {
        key: string;
        trackId: string;
        controller: AbortController;
    } | null = null;
    private isPumping = false;
    /** Set after a failure that the next track would repeat. */
    private isStopped = false;
    /** Failures that a full device could not store. */
    private readonly unsavedFailures = new Map<string, TransferFailureReason>();

    private readonly artwork: ArtworkFiller;

    constructor(private readonly deps: DeviceLibraryDependencies) {
        this.artwork = new ArtworkFiller(deps);
    }

    getState = (): DeviceLibraryState => this.state;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    private publish(change: Partial<DeviceLibraryState>): void {
        this.state = { ...this.state, ...change };
        this.listeners.forEach((listener) => listener());
    }

    /** Opens one account. Opening it again only refreshes the lists. */
    async open(scope: string): Promise<void> {
        if (this.state.scope === scope && this.session) return this.refresh();
        this.close();
        const session = new AbortController();
        this.session = session;
        this.publish({ phase: "opening", scope });
        try {
            await this.deps.storage.sweep(this.deps.now());
            await this.refresh();
            if (session.signal.aborted) return;
            this.publish({ phase: "ready" });
        } catch (error) {
            if (session.signal.aborted) return;
            this.report("open", error);
            this.publish({ phase: "failed" });
        }
    }

    /**
     * Waits for the lists of the account. A page shows its buttons before
     * this browser has opened them. It also ends when opening fails or takes
     * too long, and a request then answers that the library is closed.
     */
    whenOpen(limitMs = OPEN_WAIT_MS): Promise<void> {
        const isSettled = () =>
            this.state.settings !== null || this.state.phase === "failed";
        if (isSettled()) return Promise.resolve();
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                unsubscribe();
                resolve();
            };
            const timer = setTimeout(finish, limitMs);
            const unsubscribe = this.subscribe(() => {
                if (isSettled()) finish();
            });
        });
    }

    /** Shows that this browser refused the storage for the account. */
    markFailed(): void {
        if (this.state.phase !== "ready") this.publish({ phase: "failed" });
    }

    /** Stops all work and forgets the account. It deletes nothing. */
    close(): void {
        this.session?.abort();
        this.session = null;
        this.running?.controller.abort();
        this.unsavedFailures.clear();
        this.publish(CLOSED);
    }

    /** Reads the stored lists again. */
    async refresh(): Promise<void> {
        const { scope } = this.state;
        const session = this.session;
        if (!scope || !session) return;
        const { storage, readSpace, isPersistent } = this.deps;
        const [profile, files, transfers, space, persistent] =
            await Promise.all([
                storage.readProfile(scope),
                storage.listFiles(scope),
                storage.listTransfers(scope),
                readSpace(),
                isPersistent(),
            ]);
        if (session.signal.aborted) return;
        if (!profile) throw new Error("Device profile is missing");
        this.publish({
            profileId: profile.profileId,
            settings: {
                budgetBytes: profile.budgetBytes,
                quality: profile.quality,
            },
            files: files.sort((a, b) => a.savedAt - b.savedAt),
            transfers: transfers
                .map((transfer) => this.withFailure(transfer))
                .sort((a, b) => a.addedAt - b.addedAt),
            space,
            isPersistent: persistent,
        });
    }

    private withFailure(transfer: DeviceTransfer): DeviceTransfer {
        const unsaved = this.unsavedFailures.get(toKeyText(transfer));
        return unsaved ? { ...transfer, failure: unsaved } : transfer;
    }

    private async changed(): Promise<void> {
        await this.refresh();
        this.deps.announceChange();
    }

    /** Queues tracks for saving, unless their estimate exceeds the budget. */
    async save(
        tracks: readonly Track[],
        options: SaveOptions = {},
    ): Promise<SaveOutcome> {
        const { scope, files, transfers, settings } = this.state;
        const { session } = this;
        const quality = options.quality ?? settings?.quality;
        if (!scope || !settings || !quality) return { status: "closed" };
        const selected = selectTracksToSave(tracks, files, transfers);
        if (selected.length === 0) return { status: "nothingToSave" };
        const neededBytes = estimateAddedBytes(
            selected.map((track) => ({ track, quality, file: null })),
            files,
        );
        const availableBytes = Math.max(
            0,
            settings.budgetBytes -
                sumBytes(files) -
                estimateAddedBytes(transfers, files),
        );
        if (neededBytes > availableBytes) {
            return { status: "overBudget", neededBytes, availableBytes };
        }
        if (!this.state.isPersistent) {
            this.publish({
                isPersistent: await this.deps.requestPersistence(),
            });
        }
        // The question above can outlast the account.
        if (this.session !== session) return { status: "closed" };
        const addedAt = this.deps.now();
        await this.deps.storage.addTransfers(
            selected.map((track, at) => ({
                scope,
                trackId: track.id,
                quality,
                fileId: this.deps.createId(),
                track,
                albumOrder: options.albumOrder?.get(track.id),
                addedAt: addedAt + at / selected.length,
                failure: null,
                file: null,
            })),
        );
        await this.changed();
        this.restartQueue();
        return { status: "queued", count: selected.length };
    }

    /** Ends transfers and deletes their parts. */
    async cancel(keys: readonly DeviceFileKey[]): Promise<void> {
        const cancelled = new Set(keys.map(toKeyText));
        cancelled.forEach((key) => this.unsavedFailures.delete(key));
        await this.deps.storage.deleteTransfers(keys);
        if (this.running && cancelled.has(this.running.key)) {
            this.running.controller.abort();
        }
        await this.changed();
        this.restartQueue();
    }

    /** Continues transfers that stopped. Without keys it continues all. */
    async retry(keys?: readonly DeviceFileKey[]): Promise<void> {
        const wanted = keys && new Set(keys.map(toKeyText));
        const stopped = this.state.transfers.filter(
            (transfer) =>
                transfer.failure !== null &&
                (!wanted || wanted.has(toKeyText(transfer))),
        );
        for (const transfer of stopped) {
            await this.updateTransfer({ ...transfer, failure: null });
            this.unsavedFailures.delete(toKeyText(transfer));
        }
        if (stopped.length > 0) await this.changed();
        this.restartQueue();
    }

    private restartQueue(): void {
        this.isStopped = false;
        void this.pump();
    }

    /** Continues after a lost connection. Other failures need a decision. */
    async resume(): Promise<void> {
        this.fillArtwork();
        await this.retry(
            this.state.transfers.filter(({ failure }) => failure === "network"),
        );
    }

    /** Fetches missing covers in the background. Music never waits for it. */
    fillArtwork(): void {
        const { scope, files } = this.state;
        const signal = this.session?.signal;
        if (!scope || !signal || this.deps.isServerUnreachable()) return;
        const onSaved = () =>
            this.publish({ artworkVersion: this.state.artworkVersion + 1 });
        void this.artwork.fill({ scope, files, signal, onSaved });
    }

    /**
     * Removes tracks from this device. It also ends their transfers, so that a
     * track that is still being saved does not come back.
     */
    async remove(trackIds: readonly string[]): Promise<void> {
        const { scope, transfers } = this.state;
        if (!scope) return;
        const removed = new Set(trackIds);
        await this.deps.storage.deleteTracks(scope, trackIds);
        for (const transfer of transfers) {
            if (!removed.has(transfer.trackId)) continue;
            this.unsavedFailures.delete(toKeyText(transfer));
        }
        if (this.running && removed.has(this.running.trackId)) {
            this.running.controller.abort();
        }
        await this.changed();
        this.restartQueue();
    }

    async updateSettings(
        change: Partial<Pick<DeviceProfile, "budgetBytes" | "quality">>,
    ): Promise<void> {
        const { scope } = this.state;
        const { session } = this;
        if (!scope) return;
        const profile = await this.deps.storage.readProfile(scope);
        if (!profile || this.session !== session) return;
        const { budgetBytes, quality } = { ...profile, ...change };
        await this.deps.storage.writeProfile({
            ...profile,
            budgetBytes,
            quality,
        });
        this.publish({ settings: { budgetBytes, quality } });
        this.deps.announceChange();
    }

    /** Records that the browser lost a file, so the page can name it. */
    async markMissing(file: SavedFile): Promise<void> {
        await this.deps.storage.updateFile({ ...file, isMissing: true });
        await this.changed();
    }

    /** Asks the server which saved files still match the library. */
    async reconcile(): Promise<void> {
        const { files } = this.state;
        const session = this.session;
        if (files.length === 0 || this.deps.isServerUnreachable()) return;
        try {
            for (let at = 0; at < files.length; at += RECONCILE_BATCH) {
                const batch = files.slice(at, at + RECONCILE_BATCH);
                const statuses = await this.deps.reconcile(batch);
                if (!session || session.signal.aborted) return;
                await this.applyStatuses(batch, statuses);
            }
            await this.changed();
        } catch (error) {
            this.report("reconcile", error);
        }
    }

    private async applyStatuses(
        files: readonly SavedFile[],
        statuses: readonly LibraryStatus[],
    ): Promise<void> {
        for (const [at, file] of files.entries()) {
            const libraryStatus = statuses[at];
            if (libraryStatus && libraryStatus !== file.libraryStatus) {
                await this.deps.storage.updateFile({ ...file, libraryStatus });
            }
        }
    }

    /** True while this tab transfers a file. */
    isTransferring(): boolean {
        return this.running !== null;
    }

    /** Transfers waiting tracks one at a time until none is left. */
    async pump(): Promise<void> {
        const { scope } = this.state;
        const session = this.session;
        if (this.isPumping || !scope || !session) return;
        if (this.deps.isServerUnreachable()) return;
        this.isPumping = true;
        try {
            while (this.nextTransfer() && !session.signal.aborted) {
                await this.deps.withTransferLock(scope, session.signal, () =>
                    this.drain(session.signal),
                );
            }
        } catch (error) {
            if (!session.signal.aborted) this.report("transfer", error);
        } finally {
            this.isPumping = false;
        }
        // Another account may have opened while the last transfer ended.
        if (this.session !== session) void this.pump();
    }

    private nextTransfer(): DeviceTransfer | null {
        if (this.isStopped) return null;
        const waiting = this.state.transfers.find(
            ({ failure }) => failure === null,
        );
        return waiting ?? null;
    }

    private async drain(signal: AbortSignal): Promise<void> {
        // The previous owner of the lock may have finished some of the work.
        await this.refresh();
        for (
            let transfer = this.nextTransfer();
            transfer && !signal.aborted;
            transfer = this.nextTransfer()
        ) {
            await this.runTransfer(transfer, signal);
            if (signal.aborted) return;
            await this.changed();
            this.fillArtwork();
        }
    }

    private async runTransfer(
        transfer: DeviceTransfer,
        session: AbortSignal,
    ): Promise<void> {
        const controller = new AbortController();
        const key = toKeyText(transfer);
        this.running = { key, trackId: transfer.trackId, controller };
        try {
            await transferTrack(
                transfer,
                this.transferDependencies(transfer),
                controller.signal,
            );
        } catch (error) {
            const isEnded =
                controller.signal.aborted ||
                error instanceof TransferRemovedError;
            if (!isEnded) await this.recordFailure(transfer, error);
        } finally {
            this.running = null;
            if (!session.aborted) this.publish({ active: null });
        }
    }

    private transferDependencies(
        transfer: DeviceTransfer,
    ): TransferDependencies {
        const key = toKeyText(transfer);
        return {
            ...this.deps,
            onProgress: (receivedBytes, totalBytes) =>
                this.publish({ active: { key, receivedBytes, totalBytes } }),
            readLimits: async () => {
                const space = await this.deps.readSpace();
                return {
                    usedBytes: sumBytes(
                        withoutTrack(this.state.files, transfer.trackId),
                    ),
                    budgetBytes: this.state.settings?.budgetBytes ?? 0,
                    freeBytes: space
                        ? space.quotaBytes - space.usageBytes
                        : null,
                };
            },
        };
    }

    private async recordFailure(
        transfer: DeviceTransfer,
        error: unknown,
    ): Promise<void> {
        const failure = toFailureReason(error);
        this.isStopped = stopsQueue(failure);
        this.report("transfer", failure);
        const rows = await this.deps.storage.listTransfers(transfer.scope);
        const current = rows.find(
            (row) => toKeyText(row) === toKeyText(transfer),
        );
        if (!current) return;
        // Verified parts stay, so that a retry needs only the rest. Cancel
        // frees them.
        await this.updateTransfer({ ...current, failure });
    }

    private async updateTransfer(transfer: DeviceTransfer): Promise<void> {
        try {
            await this.deps.storage.updateTransfer(transfer);
        } catch (error) {
            const isFull = error instanceof DeviceStorageFullError;
            if (!isFull && !(error instanceof TransferRemovedError)) {
                throw error;
            }
            if (isFull && transfer.failure) {
                this.unsavedFailures.set(toKeyText(transfer), transfer.failure);
            }
        }
    }

    private report(operation: string, error: unknown): void {
        const reason =
            typeof error === "string"
                ? error
                : error instanceof Error
                  ? error.name
                  : "unknown";
        this.deps.onFailure(operation, reason);
    }
}
