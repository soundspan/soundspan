/** Close enough to a target to say that the player arrived there. */
const LANDING_TOLERANCE_SEC = 2;

/** Playback of one episode that an automatic save may report. */
export interface ListenedPosition {
    id: string;
    position: number;
}

/**
 * Decides which position reports are real listening. Listening counts only
 * after the start lookup, and any move it caused, is over, so a short listen
 * never overwrites a position from another device.
 */
export class EpisodeListening {
    private previous: number | null = null;
    private pending: { target: number | null; until: number } | null = null;

    /** Begin a playback. Nothing counts until the lookup is settled. */
    start(hasLookup: boolean) {
        this.previous = null;
        this.pending = hasLookup ? { target: null, until: Infinity } : null;
    }

    /** Wait until the player arrives, or until a move that never does expires. */
    waitFor(target: number, until: number) {
        this.pending = { target, until };
    }

    /** Count from here on: the lookup changed nothing, or the listener moved. */
    settle() {
        this.previous = null;
        this.pending = null;
    }

    /** The position is about to change without playback. */
    jump() {
        this.previous = null;
    }

    /** Whether playback moved forward since the last report. */
    report(position: number, now: number): boolean {
        if (this.pending) {
            const { target, until } = this.pending;
            const hasLanded =
                target !== null &&
                Math.abs(position - target) <= LANDING_TOLERANCE_SEC;
            if (!hasLanded && now < until) return false;
            this.settle();
        }
        const movedOn = this.previous !== null && position > this.previous;
        this.previous = position;
        return movedOn;
    }
}
