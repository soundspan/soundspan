import { isSessionRejection } from "@/lib/api/core";
import type { HeardPlay, PlayTransport } from "@/lib/audio/playRecorder";
import { OFFLINE_ACCESS_MS } from "./scope";
import type { DeviceStorage } from "./storage";
import type { QueuedPlay } from "./types";

/** The server rejects plays that are older than this. */
const MAX_PLAY_AGE_MS = OFFLINE_ACCESS_MS;
/** Limits the space and the length of one delivery. */
const MAX_QUEUED_PLAYS = 5_000;
const FIRST_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60 * 1000;

/** The stored account that a play belongs to. */
export interface PlayOwner {
    scope: string;
    profileId: string;
}

interface OutboxDependencies {
    storage: DeviceStorage;
    /** The open account, or null when nothing is stored. */
    getOwner(): PlayOwner | null;
    isServerUnreachable(): boolean;
    /** Sends one play. The play id makes a repeat harmless. */
    deliver(play: QueuedPlay): Promise<unknown>;
    /** Runs work in one tab at a time, so that plays keep their order. */
    withLock(scope: string, work: () => Promise<void>): Promise<void>;
    schedule(work: () => void, delayMs: number): void;
    now(): number;
    /** Tells the listener that plays could not be kept. */
    onDropped(count: number): void;
    onFailure(): void;
}

/**
 * What to do with a play that the server did not accept. "stop" means that
 * the session ended, so the play waits for the next sign-in of its account.
 */
export function classifyDeliveryFailure(
    error: unknown,
): "retry" | "drop" | "stop" {
    if (isSessionRejection(error)) return "stop";
    const status =
        error instanceof Error && "status" in error ? error.status : null;
    if (typeof status !== "number") return "retry";
    // Any other 401 passes once the token is renewed or a proxy lets it in.
    const isTemporary =
        status === 401 || status === 408 || status === 429 || status >= 500;
    return isTemporary ? "retry" : "drop";
}

/** Splits waiting plays into those to send and those that are too old. */
export function splitByAge(
    plays: readonly QueuedPlay[],
    now: number,
): { fresh: QueuedPlay[]; expired: QueuedPlay[] } {
    const isFresh = (play: QueuedPlay) => now - play.playedAt < MAX_PLAY_AGE_MS;
    return {
        fresh: plays.filter(isFresh),
        expired: plays.filter((play) => !isFresh(play)),
    };
}

/** Keeps plays while the server is unreachable and sends them in order. */
export class PlayOutbox {
    private retryMs = FIRST_RETRY_MS;
    private isRetryScheduled = false;
    private flushing: Promise<void> | null = null;

    constructor(private readonly deps: OutboxDependencies) {}

    /** Account that owns a play heard right now. Null keeps no plays. */
    getOwner(): PlayOwner | null {
        return this.deps.getOwner();
    }

    private getScope(): string | null {
        return this.getOwner()?.scope ?? null;
    }

    /**
     * Keeps a play for its account, also when that account just locked. A
     * listener who deleted the account's music deleted this play too.
     */
    async add(
        { scope, profileId }: PlayOwner,
        play: HeardPlay,
        completed: boolean,
    ): Promise<void> {
        const { storage } = this.deps;
        const isKept = await storage.putPlay(
            {
                scope,
                playId: play.playId,
                playedAt: play.startedAt.getTime(),
                completed,
                track: play.track,
            },
            profileId,
        );
        if (!isKept) return;
        await this.enforceLimit(scope);
        this.scheduleRetry();
    }

    /** Marks a waiting play as finished. False when it was delivered. */
    async complete(playId: string): Promise<boolean> {
        const scope = this.getScope();
        return scope ? this.deps.storage.completePlay(scope, playId) : false;
    }

    private async enforceLimit(scope: string): Promise<void> {
        const plays = await this.deps.storage.listPlays(scope);
        if (plays.length <= MAX_QUEUED_PLAYS) return;
        const excess = plays.slice(0, plays.length - MAX_QUEUED_PLAYS);
        await this.deps.storage.deletePlays(excess);
        this.deps.onDropped(excess.length);
    }

    /** Sends waiting plays. Calls during a delivery share it. */
    flush(): Promise<void> {
        this.flushing ??= this.deliverAll().finally(() => {
            this.flushing = null;
        });
        return this.flushing;
    }

    private async deliverAll(): Promise<void> {
        const scope = this.getScope();
        if (!scope || this.deps.isServerUnreachable()) return;
        try {
            await this.deps.withLock(scope, () => this.deliverScope(scope));
        } catch {
            this.deps.onFailure();
            this.scheduleRetry();
        }
    }

    private async deliverScope(scope: string): Promise<void> {
        const { storage, now, onDropped } = this.deps;
        const plays = await storage.listPlays(scope);
        const { fresh, expired } = splitByAge(plays, now());
        await storage.deletePlays(expired);
        let dropped = expired.length;
        for (const play of fresh) {
            // The account can change while a play is on its way.
            if (this.getScope() !== scope) break;
            const outcome = await this.deliverPlay(play);
            if (outcome === "drop") dropped += 1;
            if (outcome === "stop") break;
            if (outcome === "retry") {
                this.scheduleRetry();
                break;
            }
            this.retryMs = FIRST_RETRY_MS;
            if (outcome === "changed") this.scheduleRetry();
        }
        if (dropped > 0) onDropped(dropped);
    }

    private async deliverPlay(
        play: QueuedPlay,
    ): Promise<"sent" | "changed" | "drop" | "stop" | "retry"> {
        const { storage, deliver } = this.deps;
        try {
            await deliver(play);
        } catch (error) {
            const outcome = classifyDeliveryFailure(error);
            if (outcome === "drop") await storage.deletePlays([play]);
            return outcome;
        }
        // A play that finished meanwhile stays, and its end is sent next time.
        return (await storage.settlePlay(play)) ? "sent" : "changed";
    }

    private scheduleRetry(): void {
        if (this.isRetryScheduled || this.deps.isServerUnreachable()) return;
        this.isRetryScheduled = true;
        this.deps.schedule(() => {
            this.isRetryScheduled = false;
            void this.flush();
        }, this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
    }
}

/**
 * Sends plays to the server and keeps those that cannot reach it. Without an
 * open device library it leaves failures to the recorder.
 */
export function createOutboxTransport(
    server: PlayTransport,
    outbox: PlayOutbox,
    isServerUnreachable: () => boolean,
): PlayTransport {
    const sendOrKeep = async (
        play: HeardPlay,
        completed: boolean,
        send: () => Promise<unknown>,
    ): Promise<unknown> => {
        // The answer can come after the account changed.
        const owner = outbox.getOwner();
        if (!owner) return send();
        if (isServerUnreachable()) return outbox.add(owner, play, completed);
        try {
            return await send();
        } catch (error) {
            if (classifyDeliveryFailure(error) === "drop") throw error;
            return outbox.add(owner, play, completed);
        }
    };
    return {
        start: (play, isLate) =>
            sendOrKeep(play, false, () => server.start(play, isLate)),
        complete: async (play) => {
            if (await outbox.complete(play.playId)) {
                void outbox.flush();
                return;
            }
            return sendOrKeep(play, true, () => server.complete(play));
        },
        recordCompleted: (play) =>
            sendOrKeep(play, true, () => server.recordCompleted(play)),
    };
}
