/**
 * One lock for all tabs. Transfers share it, and the activation of a new
 * service worker needs it alone. An activation therefore never happens during
 * a transfer, and no transfer starts during an activation.
 */
const UPDATE_LOCK = "soundspan-worker-update";

/** Runs a transfer while no tab activates a new worker. */
export async function whileNoUpdate(
    signal: AbortSignal,
    work: () => Promise<void>,
): Promise<void> {
    if (!navigator.locks) return work();
    await navigator.locks.request(
        UPDATE_LOCK,
        { mode: "shared", signal },
        work,
    );
}

/**
 * Runs the activation unless a tab transfers. Returns false when it has to
 * wait. Without Web Locks the caller can only check its own tab.
 */
export function whileNoTransfer(
    activate: () => Promise<void>,
): Promise<boolean> | null {
    if (!navigator.locks) return null;
    return navigator.locks.request(
        UPDATE_LOCK,
        { ifAvailable: true },
        async (lock) => {
            if (!lock) return false;
            await activate();
            return true;
        },
    );
}
