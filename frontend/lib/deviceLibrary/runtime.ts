import { api } from "@/lib/api";
import { frontendLogger } from "@/lib/logger";
import { DeviceAccess, type AccountMarker } from "./access";
import { DEVICE_ACCOUNT_KEY } from "./accountKey";
import { AppShellSync, requestShell } from "./appShell";
import { isServerUnreachable } from "./connection";
import { DeviceFileUrls } from "./fileUrls";
import { FirstIndex } from "./firstIndex";
import { createIndexedDbStorage } from "./indexedDbStorage";
import { DeviceLibrary, type DeviceLibraryDependencies } from "./library";
import { observeFileChanges } from "./observedStorage";
import { PlayOutbox } from "./playOutbox";
import {
    findUnsupportedReason,
    readBrowserCapabilities,
    type UnsupportedReason,
} from "./support";
import { whileNoUpdate } from "./updateLock";
import { keepsArtworkPrivate } from "./workerRequest";

/**
 * Composition of the device library for the browser. Modules with decisions
 * take their dependencies as arguments. Only this file reads globals.
 */

const log = frontendLogger.child("DeviceLibrary");
const CHANNEL_NAME = "soundspan-device-library";
/** Artwork requests have this size on the device page and in the player. */
const ARTWORK_SIZE_PX = 640;

const database = createIndexedDbStorage();
const storage = observeFileChanges(database, () => void appShell?.refresh());

type ChannelMessage = "changed" | "shell";

function createChannel(): BroadcastChannel | null {
    if (typeof BroadcastChannel === "undefined") return null;
    const channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = ({ data }: MessageEvent<ChannelMessage>) => {
        if (data === "shell") void appShell?.followOtherTab();
        else void deviceLibrary.refresh().catch(() => {});
    };
    return channel;
}

let channel: BroadcastChannel | null = null;

function createAppShell(): AppShellSync | null {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) {
        return null;
    }
    const shell = new AppShellSync({
        hasFiles: () => database.hasAnyFile(),
        request: requestShell,
        schedule: (work, delayMs) => {
            const timer = setTimeout(work, delayMs);
            return () => clearTimeout(timer);
        },
        announce: () => channel?.postMessage("shell"),
        onFailure: () => log.warn("The offline page could not be checked"),
    });
    navigator.serviceWorker.addEventListener("controllerchange", () => {
        shell.resync();
        // The previous worker may have been unsafe for artwork.
        deviceLibrary.fillArtwork();
    });
    return shell;
}

const appShell = createAppShell();

/** Whether the app opens without a server. Null when unknown or not needed. */
export const offlineOpening = {
    subscribe: (listener: () => void) =>
        appShell?.subscribe(listener) ?? (() => undefined),
    getReadiness: () => appShell?.getReadiness() ?? null,
};

async function digest(bytes: ArrayBuffer): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, "0"),
    ).join("");
}

function wait(delayMs: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop);
            resolve();
        }, delayMs);
        signal.addEventListener("abort", stop, { once: true });
    });
}

/** Runs work under a lock that all tabs share, when the browser has locks. */
async function withLock(
    name: string,
    work: () => Promise<void>,
    signal?: AbortSignal,
): Promise<void> {
    if (!navigator.locks) return work();
    await navigator.locks.request(name, signal ? { signal } : {}, work);
}

async function readSpace() {
    if (!navigator.storage?.estimate) return null;
    const { usage, quota } = await navigator.storage.estimate();
    return usage === undefined || quota === undefined
        ? null
        : { usageBytes: usage, quotaBytes: quota };
}

const libraryDependencies: DeviceLibraryDependencies = {
    storage,
    api: {
        prepare: (trackId, quality, signal) =>
            api.prepareDeviceFile(trackId, quality, signal),
        fetchPart: (file, index, signal) =>
            api.getDeviceFilePart(file, index, signal),
    },
    fetchArtwork: (coverId, signal) =>
        api.getDeviceArtwork(
            api.getCoverArtUrl(coverId, ARTWORK_SIZE_PX, false),
            signal,
        ),
    canFetchArtwork: keepsArtworkPrivate,
    digest,
    createId: () => crypto.randomUUID(),
    now: () => Date.now(),
    wait,
    isServerUnreachable,
    withTransferLock: (scope, signal, work) =>
        withLock(
            `soundspan-transfer:${scope}`,
            () => whileNoUpdate(signal, work),
            signal,
        ),
    readSpace,
    isPersistent: async () => (await navigator.storage?.persisted?.()) ?? false,
    requestPersistence: async () =>
        (await navigator.storage?.persist?.()) ?? false,
    reconcile: (files) =>
        api.reconcileDeviceFiles(
            files.map(({ trackId, version, quality }) => ({
                trackId,
                version,
                quality,
            })),
        ),
    announceChange: () => channel?.postMessage("changed"),
    onArtworkFailure: () => log.warn("Artwork could not be saved"),
    onFailure: (operation, reason) =>
        log.warn("Device library operation failed", { operation, reason }),
};

/** Saved music of the open account. */
export const deviceLibrary = new DeviceLibrary(libraryDependencies);

/** Opens the saved music of one account and follows changes in other tabs. */
export async function openDeviceLibrary(scope: string): Promise<void> {
    channel ??= createChannel();
    await deviceLibrary.open(scope);
}

/** Deletes abandoned accounts. It also runs while nobody is signed in. */
export async function sweepDeviceStorage(): Promise<void> {
    await storage.sweep(Date.now());
}

const firstIndex = new FirstIndex(
    deviceLibrary,
    () => getUnsupportedReason() === null,
);

/** Waits a moment for the first list of saved files. Null when it is known. */
export function waitForFirstIndex(): Promise<void> | null {
    return firstIndex.wait();
}

/** Locks the saved music of this tab. It deletes nothing. */
export function closeDeviceLibrary(): void {
    firstIndex.reset();
    deviceFileUrls.close();
    deviceLibrary.close();
}

/** Object URLs of saved music. */
export const deviceFileUrls = new DeviceFileUrls({
    listFiles: () => deviceLibrary.getState().files,
    readFile: (file) => storage.readFile(file),
    onMissing: (file) => {
        log.warn("A saved file is missing");
        void deviceLibrary.markMissing(file).catch(() => {});
    },
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
});

const accountMarker: AccountMarker = {
    read: () =>
        typeof localStorage === "undefined"
            ? null
            : localStorage.getItem(DEVICE_ACCOUNT_KEY),
    write: (scope) => localStorage.setItem(DEVICE_ACCOUNT_KEY, scope),
    clear: () => localStorage.removeItem(DEVICE_ACCOUNT_KEY),
};

/** Offline access of accounts on this device. */
export const deviceAccess = new DeviceAccess({
    storage,
    marker: accountMarker,
    now: () => Date.now(),
    createId: () => crypto.randomUUID(),
    hasSession: () => Boolean(api.getToken?.()),
    readServer: () => api.getServerIdentity(),
});
// The first token refresh can end before React starts.
if (typeof window !== "undefined" && accountMarker.read()) {
    deviceAccess.capture();
}

const droppedPlayListeners = new Set<(count: number) => void>();

/** Reports plays that were too old or that the server refused. */
export function onDroppedPlays(listener: (count: number) => void): () => void {
    droppedPlayListeners.add(listener);
    return () => droppedPlayListeners.delete(listener);
}

/** Plays that wait for the server. */
export const playOutbox = new PlayOutbox({
    storage,
    getOwner: () => {
        const { phase, scope, profileId } = deviceLibrary.getState();
        return phase === "ready" && scope && profileId
            ? { scope, profileId }
            : null;
    },
    isServerUnreachable,
    deliver: ({ playId, playedAt, completed, track }) =>
        api.logPlay({
            ...track,
            playId,
            playedAt: new Date(playedAt).toISOString(),
            completed,
        }),
    withLock: (scope, work) => withLock(`soundspan-plays:${scope}`, work),
    schedule: (work, delayMs) => void setTimeout(work, delayMs),
    now: () => Date.now(),
    onDropped: (count) =>
        droppedPlayListeners.forEach((listener) => listener(count)),
    onFailure: () => log.warn("Waiting plays could not be sent"),
});

/** Reads the artwork that belongs to saved music. */
export function readDeviceArtwork(scope: string): Promise<Map<string, Blob>> {
    return storage.listArtwork(scope);
}

/** Returns why this browser cannot save music, or null when it can. */
export function getUnsupportedReason(): UnsupportedReason | null {
    return findUnsupportedReason(readBrowserCapabilities());
}
