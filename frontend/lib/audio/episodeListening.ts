/** Close enough to a target to say that the player arrived there. */
const LANDING_TOLERANCE_SEC = 2;

/** Playback of one episode that an automatic save may report. */
export interface ListenedPosition {
    id: string;
    position: number;
}

/**
 * Decides which position reports are real listening. Listening counts only
 * after the start lookup and any pending seek are over, so a short listen never
 * overwrites a position from another device or one the listener just chose.
 */
export class EpisodeListening {
    private previous: number | null = null;
    private hasLookup = false;
    private seek: { target: number; until: number } | null = null;

    /** Another episode was loaded. */
    reset() {
        this.start(false);
        this.seek = null;
    }

    /** Begin a playback. A seek from before it can still be on its way. */
    start(hasLookup: boolean) {
        this.previous = null;
        this.hasLookup = hasLookup;
    }

    /** The lookup has an answer, or a seek made it pointless. */
    endLookup() {
        this.hasLookup = false;
    }

    /** Wait until the player arrives. A seek that never lands expires. */
    waitFor(target: number, until: number) {
        this.seek = { target, until };
    }

    /** The position is about to change without playback. */
    jump() {
        this.previous = null;
    }

    /** Whether playback moved forward since the last report. */
    report(position: number, now: number): boolean {
        if (this.hasLookup || this.isSeeking(position, now)) return false;
        const movedOn = this.previous !== null && position > this.previous;
        this.previous = position;
        return movedOn;
    }

    private isSeeking(position: number, now: number): boolean {
        if (!this.seek) return false;
        const { target, until } = this.seek;
        const hasLanded = Math.abs(position - target) <= LANDING_TOLERANCE_SEC;
        if (!hasLanded && now < until) return true;
        this.seek = null;
        this.previous = null;
        return false;
    }
}
