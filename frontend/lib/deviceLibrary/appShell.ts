import { askWorker } from "./workerRequest";

/**
 * Keeps the service worker's offline page in step with saved music. The
 * worker owns the cached files. A request counts only after the worker
 * confirmed it, because an older worker ignores it and a build can fail.
 */

const RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000];

/** A first build takes a few seconds. A slower one needs an explanation. */
export const SILENCE_MS = 8_000;

/** What the worker says about a request. */
export interface ShellAnswer {
    ok?: boolean;
    /** The app opens without a server, also with a previous version. */
    isReady?: boolean;
}

interface AppShellDependencies {
    /** Whether any account on this device has saved music. */
    hasFiles(): Promise<boolean>;
    /** Asks the active worker. Null when it did not answer. */
    request(shouldKeep: boolean): Promise<ShellAnswer | null>;
    schedule(work: () => void, delayMs: number): () => void;
    /** Tells other tabs that this tab gave the worker another request. */
    announce(): void;
    onFailure(): void;
}

/**
 * Owns the state that the worker should have. Storage decides it, so the music
 * of a locked account counts too. Every change sends a request, also a change
 * back: the opposite request can still be running, and the worker completes
 * requests in order.
 */
export class AppShellSync {
    private wanted: boolean | null = null;
    /** Grows with every request, so that an earlier answer or retry ends. */
    private generation = 0;
    private reads = 0;
    private failures = 0;
    private cancelRetry: (() => void) | null = null;
    /** Null while nothing is known or nothing is needed. */
    private isReady: boolean | null = null;
    private readonly listeners = new Set<() => void>();

    constructor(private readonly deps: AppShellDependencies) {}

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    };

    /** Whether saved music opens without a server. Null when unknown. */
    getReadiness = (): boolean | null => this.isReady;

    private setReadiness(isReady: boolean | null): void {
        if (this.isReady === isReady) return;
        this.isReady = isReady;
        this.listeners.forEach((listener) => listener());
    }

    /** Reads the storage again. Call it after every change of saved music. */
    async refresh(): Promise<void> {
        if (await this.update()) this.deps.announce();
    }

    /** Another tab gave the worker a request, so the last one is unknown. */
    async followOtherTab(): Promise<void> {
        this.wanted = null;
        await this.update();
    }

    /** Asks again, because another worker took over. */
    resync(): void {
        if (this.wanted !== null) this.restart();
    }

    private async update(): Promise<boolean> {
        this.reads += 1;
        const read = this.reads;
        let hasFiles: boolean;
        try {
            hasFiles = await this.deps.hasFiles();
        } catch {
            // An unreadable storage is no reason to drop the page.
            this.deps.onFailure();
            return false;
        }
        if (read !== this.reads || hasFiles === this.wanted) return false;
        this.wanted = hasFiles;
        this.setReadiness(null);
        this.restart();
        return true;
    }

    private restart(): void {
        this.generation += 1;
        this.failures = 0;
        void this.send(this.generation);
    }

    private async send(generation: number): Promise<void> {
        this.cancelRetry?.();
        this.cancelRetry = null;
        const { wanted } = this;
        if (wanted === null) return;
        const isCurrent = () => generation === this.generation;
        const stopWaiting = this.deps.schedule(() => {
            if (wanted && isCurrent() && this.isReady === null) {
                this.setReadiness(false);
            }
        }, SILENCE_MS);
        const answer = await this.deps.request(wanted).catch(() => null);
        stopWaiting();
        if (!isCurrent()) return;
        const isDone = answer?.ok === true;
        if (wanted) this.setReadiness(isDone || answer?.isReady === true);
        if (isDone) return;
        // The last delay repeats for as long as the app stays open.
        const last = RETRY_DELAYS_MS.length - 1;
        const delayMs = RETRY_DELAYS_MS[Math.min(this.failures, last)];
        this.failures += 1;
        this.cancelRetry = this.deps.schedule(
            () => void this.send(generation),
            delayMs,
        );
    }
}

/** A first build stores a few megabytes, also over a slow connection. */
const ANSWER_TIMEOUT_MS = 3 * 60_000;

/** A failed registration leaves `ready` waiting for ever. */
const READY_TIMEOUT_MS = 10_000;

async function findActiveWorker(): Promise<ServiceWorker | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), READY_TIMEOUT_MS);
    });
    const registration = await Promise.race([
        navigator.serviceWorker.ready,
        deadline,
    ]);
    clearTimeout(timer);
    return registration?.active ?? null;
}

/** Sends one keep or drop request to the active worker. */
export async function requestShell(
    shouldKeep: boolean,
): Promise<ShellAnswer | null> {
    const worker = await findActiveWorker();
    if (!worker) return null;
    const type = shouldKeep ? "KEEP_DEVICE_SHELL" : "DROP_DEVICE_SHELL";
    return askWorker<ShellAnswer>(worker, type, ANSWER_TIMEOUT_MS);
}
