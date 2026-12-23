import type { DeviceLibrary } from "./library";

/** Storage opens in a moment. A slower one must not delay the stream. */
const FIRST_INDEX_TIMEOUT_MS = 1_000;

/**
 * Lets the player wait for the list of saved files after a launch. The player
 * restores its selection before the server has confirmed the account, and a
 * stream that started then would hide the saved copy.
 */
export class FirstIndex {
    /** The wait happens once per account, also when it ended by the timeout. */
    private isOver = false;

    constructor(
        private readonly library: Pick<DeviceLibrary, "getState" | "subscribe">,
        /** False when this browser cannot save music. */
        private readonly isSupported: () => boolean,
    ) {}

    /** Null when the list is known or nobody should wait for it any more. */
    wait(): Promise<void> | null {
        if (this.isOver || !this.isSupported()) return null;
        if (this.isSettled()) {
            this.isOver = true;
            return null;
        }
        return new Promise((resolve) => {
            const finish = () => {
                clearTimeout(timer);
                unsubscribe();
                this.isOver = true;
                resolve();
            };
            const timer = setTimeout(finish, FIRST_INDEX_TIMEOUT_MS);
            const unsubscribe = this.library.subscribe(() => {
                if (this.isSettled()) finish();
            });
        });
    }

    /** Another account brings another list. */
    reset(): void {
        this.isOver = false;
    }

    private isSettled(): boolean {
        const { phase } = this.library.getState();
        return phase === "ready" || phase === "failed";
    }
}
