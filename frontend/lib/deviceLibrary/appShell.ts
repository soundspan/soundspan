/**
 * Keeps the service worker's offline page in step with saved music. The
 * worker owns the cached files. A request counts only after the worker
 * confirmed it, because an older worker ignores it and a build can fail.
 */

const RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000, 10 * 60_000];

interface AppShellDependencies {
    /** Asks the active worker. False when it failed or did not answer. */
    request(shouldKeep: boolean): Promise<boolean>;
    schedule(work: () => void, delayMs: number): () => void;
}

/** Repeats the current request until the worker confirms it. */
export class AppShellSync {
    private wanted: boolean | null = null;
    private confirmed: boolean | null = null;
    private failures = 0;
    /** An answer to an earlier request must not confirm the current one. */
    private attempt = 0;
    private cancelRetry: (() => void) | null = null;

    constructor(private readonly deps: AppShellDependencies) {}

    /** Says whether this device has saved music. */
    set(hasFiles: boolean): void {
        if (this.wanted === hasFiles) return;
        this.wanted = hasFiles;
        this.restart();
    }

    /** Asks again, because another worker took over. */
    resync(): void {
        this.confirmed = null;
        this.restart();
    }

    private restart(): void {
        this.failures = 0;
        void this.send();
    }

    private async send(): Promise<void> {
        const { wanted } = this;
        this.cancelRetry?.();
        this.cancelRetry = null;
        if (wanted === null || wanted === this.confirmed) return;
        this.attempt += 1;
        const { attempt } = this;
        const isDone = await this.deps.request(wanted).catch(() => false);
        if (attempt !== this.attempt) return;
        if (isDone) {
            this.confirmed = wanted;
            return;
        }
        // The last delay repeats for as long as the app stays open.
        const last = RETRY_DELAYS_MS.length - 1;
        const delayMs = RETRY_DELAYS_MS[Math.min(this.failures, last)];
        this.failures += 1;
        this.cancelRetry = this.deps.schedule(() => void this.send(), delayMs);
    }
}

/** A first build stores a few megabytes, also over a slow connection. */
const ANSWER_TIMEOUT_MS = 3 * 60_000;

async function requestShell(shouldKeep: boolean): Promise<boolean> {
    const { active } = await navigator.serviceWorker.ready;
    if (!active) return false;
    const { port1, port2 } = new MessageChannel();
    return new Promise((resolve) => {
        const finish = (isDone: boolean) => {
            clearTimeout(timer);
            port1.close();
            resolve(isDone);
        };
        const timer = setTimeout(() => finish(false), ANSWER_TIMEOUT_MS);
        port1.onmessage = ({ data }) => finish(data?.ok === true);
        active.postMessage(
            { type: shouldKeep ? "KEEP_DEVICE_SHELL" : "DROP_DEVICE_SHELL" },
            [port2],
        );
    });
}

let shell: AppShellSync | null = null;

/** Keeps or drops the offline page. Repeats of the same answer do nothing. */
export function syncAppShell(hasFiles: boolean): void {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
        return;
    }
    if (!shell) {
        const created = new AppShellSync({
            request: requestShell,
            schedule: (work, delayMs) => {
                const timer = setTimeout(work, delayMs);
                return () => clearTimeout(timer);
            },
        });
        shell = created;
        navigator.serviceWorker.addEventListener("controllerchange", () =>
            created.resync(),
        );
    }
    shell.set(hasFiles);
}
