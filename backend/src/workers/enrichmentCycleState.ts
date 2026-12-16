import type {
    enrichmentStateService,
    EnrichmentPhase,
} from "../services/enrichmentState";
import { EnrichmentConflict } from "../services/enrichmentCommit";

type StateStore = Pick<
    typeof enrichmentStateService,
    "acknowledgeStop" | "updateState"
>;

/** Keep confirmed stops in force until a later local start or resume. */
export class EnrichmentCycleControl {
    private held = false;
    private resumeRevision = 0;

    constructor(private readonly store: StateStore) {}

    /** Whether this worker must hold the next scheduled cycle. */
    get paused(): boolean {
        return this.held;
    }

    /** Block new work after a pause or stop. */
    pause(): void {
        this.held = true;
    }

    /** Release the hold and invalidate pending stop replies. */
    resume(): void {
        this.resumeRevision++;
        this.held = false;
    }

    /** A missed notification still stops later cycles when the stored stop wins. */
    async acknowledgeStop(): Promise<void> {
        const before = this.resumeRevision;
        try {
            const stopped = await this.store.acknowledgeStop();
            if (stopped && before === this.resumeRevision) this.pause();
        } catch (error) {
            // A replacement cycle owns the state. Do not hold or overwrite it.
            if (!(error instanceof EnrichmentConflict)) throw error;
        }
    }

    /** Enter a phase or mark the cycle idle unless a competing update won. */
    async setPhase(phase: EnrichmentPhase): Promise<boolean> {
        try {
            await this.store.updateState({
                status: phase === null ? "idle" : "running",
                currentPhase: phase,
            });
            return true;
        } catch (error) {
            if (!(error instanceof EnrichmentConflict)) throw error;
            await this.acknowledgeStop();
            return false;
        }
    }

    /** Show the outstanding background stage after the podcast phase. */
    async repointBackgroundPhase(progress: {
        audioAnalysis: { pending: number; processing: number };
    }): Promise<void> {
        const audioOutstanding =
            progress.audioAnalysis.pending + progress.audioAnalysis.processing >
            0;
        await this.setPhase(audioOutstanding ? "audio" : "vibe");
    }
}
