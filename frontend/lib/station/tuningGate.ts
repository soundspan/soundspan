/**
 * Follows tuning edits that are not saved and applied yet. A start waits for
 * them, so the first song already follows what the controls show.
 */
export interface TuningGate {
    /** Announce an edit. Call the result once it was saved or given up. */
    hold: () => () => void;
    isOpen: () => boolean;
    whenOpen: () => Promise<void>;
}

/** Create a gate without edits. */
export function createTuningGate(): TuningGate {
    let holds = 0;
    let waiting: (() => void)[] = [];
    return {
        hold() {
            holds += 1;
            let isHeld = true;
            return () => {
                if (!isHeld) return;
                isHeld = false;
                holds -= 1;
                if (holds > 0) return;
                const ready = waiting;
                waiting = [];
                for (const resolve of ready) resolve();
            };
        },
        isOpen: () => holds === 0,
        whenOpen: () =>
            holds === 0
                ? Promise.resolve()
                : new Promise((resolve) => waiting.push(resolve)),
    };
}
