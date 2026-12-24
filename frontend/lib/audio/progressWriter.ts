import { EPISODE_END_SAVE_EPSILON_SEC } from "./episode-resume";

/** Snapshot owned by the player, independent of the active queue entry. */
export interface ProgressSave {
    kind: "podcast" | "audiobook";
    id: string;
    currentTime: number;
    duration: number;
    isFinished: boolean;
    intent?: "seek" | "switch" | "complete" | "reset";
}

interface ProgressEffects {
    current: () => boolean;
    write: (save: ProgressSave, signal: AbortSignal) => Promise<unknown>;
    saved: (save: ProgressSave) => void;
    failed: (kind: ProgressSave["kind"]) => void;
    jitter: () => number;
    now: () => number;
}

function pendingResult() {
    let resolve!: (saved: boolean) => void;
    const promise = new Promise<boolean>((finish) => {
        resolve = finish;
    });
    return { promise, resolve };
}

interface Entry {
    latest: ProgressSave;
    state: "writing" | "waiting" | "saved" | "failed";
    result: ReturnType<typeof pendingResult>;
    retries: number;
    notBefore: number;
    /** Another device wrote after this tab, so the last save may be overwritten. */
    remoteChanged: boolean;
    timer?: ReturnType<typeof setTimeout>;
}

const MAX_ITEMS = 32;
const MAX_DELAY_MS = 60000;
const BACKOFF_MS = [1000, 2000];

function samePosition(a: ProgressSave, b: ProgressSave) {
    return (
        a.currentTime === b.currentTime &&
        a.duration === b.duration &&
        a.isFinished === b.isFinished &&
        (a.intent === "reset") === (b.intent === "reset")
    );
}

function transient(error: unknown) {
    if (!(error instanceof Error)) return false;
    if (!("status" in error)) return error instanceof TypeError;
    return (
        typeof error.status === "number" &&
        [408, 429, 500, 502, 503, 504].includes(error.status)
    );
}

function retryHint(error: unknown) {
    return error instanceof Error &&
        "retryAfterMs" in error &&
        typeof error.retryAfterMs === "number" &&
        error.retryAfterMs > 0
        ? error.retryAfterMs
        : 0;
}

function valid(save: ProgressSave) {
    const { id, kind, currentTime, duration } = save;
    if (
        !Number.isFinite(currentTime) ||
        currentTime < 0 ||
        !Number.isFinite(duration) ||
        duration < 0
    )
        return false;
    if (!id || /[/?#]/.test(id)) return false;
    return (
        kind === "audiobook" ||
        (save.intent !== "reset" && /^[^:]+:[^:]+$/.test(id))
    );
}

function isManualAction({ intent }: ProgressSave) {
    return intent !== undefined && intent !== "switch";
}

/** Repeating a save matters only for a choice or a finish that the server may have lost. */
function mustRepeat(entry: Entry, save: ProgressSave) {
    return entry.remoteChanged && (isManualAction(save) || save.isFinished);
}

function supersededByManualAction(entry: Entry, save: ProgressSave) {
    if (isManualAction(save)) return false;
    const prior = entry.latest;
    if (
        (prior.intent === "complete" || prior.intent === "reset") &&
        (entry.state === "waiting" || entry.state === "writing")
    )
        return true;
    if (!prior.isFinished || save.isFinished) return false;
    return (
        save.currentTime === 0 ||
        save.currentTime >= save.duration - EPISODE_END_SAVE_EPSILON_SEC
    );
}

function accepted(reply: unknown) {
    return (
        !!reply &&
        typeof reply === "object" &&
        "success" in reply &&
        reply.success === true
    );
}

/** Serialize playback and manual edits for each item in one playback session. */
export class ProgressWriter {
    private readonly entries = new Map<string, Entry>();
    private readonly controller = new AbortController();

    constructor(private readonly effects: ProgressEffects) {}

    /** Cancel queued retries and settle callers without acknowledging stale writes. */
    dispose() {
        this.controller.abort();
        for (const entry of this.entries.values()) {
            clearTimeout(entry.timer);
            entry.result.resolve(false);
        }
        this.entries.clear();
    }

    private active() {
        return !this.controller.signal.aborted && this.effects.current();
    }

    private reserve() {
        if (this.entries.size < MAX_ITEMS) return true;
        for (const [key, entry] of this.entries) {
            if (
                (entry.state === "saved" || entry.state === "failed") &&
                entry.notBefore <= this.effects.now()
            ) {
                return this.entries.delete(key);
            }
        }
        return false;
    }

    /** Return true only for acknowledged writes. Share the result of identical requests. */
    submit(save: ProgressSave): Promise<boolean> {
        if (!this.active()) return Promise.resolve(false);
        const key = save.kind + ":" + save.id;
        const entry = this.entries.get(key);
        if (!valid(save) || (!entry && !this.reserve())) {
            this.effects.failed(save.kind);
            return Promise.resolve(false);
        }
        if (entry) return this.update(entry, save);
        const first: Entry = {
            latest: save,
            retries: 0,
            state: "writing",
            notBefore: 0,
            remoteChanged: false,
            result: pendingResult(),
        };
        this.entries.set(key, first);
        void this.send(first);
        return first.result.promise;
    }

    /**
     * Record that another device changed this item. The next deliberate save is
     * sent even if it repeats the last one. A write in flight continues.
     */
    noteRemoteChange({ kind, id }: Pick<ProgressSave, "kind" | "id">) {
        const entry = this.entries.get(kind + ":" + id);
        if (entry) entry.remoteChanged = true;
    }

    private update(entry: Entry, save: ProgressSave) {
        if (entry.state === "failed" && entry.notBefore > this.effects.now())
            return Promise.resolve(false);
        // A restarted book can be reset again before any new position is saved.
        // Only concurrent resets share a DELETE and its player cleanup.
        const freshReset = entry.state === "saved" && save.intent === "reset";
        if (
            !freshReset &&
            !mustRepeat(entry, save) &&
            entry.state !== "failed" &&
            samePosition(entry.latest, save)
        )
            return entry.result.promise;
        if (supersededByManualAction(entry, save))
            return Promise.resolve(false);
        entry.result.resolve(false);
        entry.latest = save;
        entry.result = pendingResult();
        entry.retries = 0;
        if (entry.state !== "waiting" && entry.state !== "writing")
            void this.send(entry);
        return entry.result.promise;
    }

    private fail(entry: Entry) {
        entry.state = "failed";
        entry.result.resolve(false);
        if (this.active()) this.effects.failed(entry.latest.kind);
    }

    private async send(entry: Entry) {
        if (!this.active()) return this.fail(entry);
        entry.state = "writing";
        entry.remoteChanged = false;
        const sent = entry.latest;
        let reply: unknown;
        try {
            reply = await this.effects.write(sent, this.controller.signal);
        } catch (error) {
            return this.handleFailure(entry, sent, error);
        }
        if (!this.active()) return this.fail(entry);
        const repeated = entry.latest !== sent && entry.remoteChanged;
        if (repeated || !samePosition(entry.latest, sent))
            return this.schedule(entry);
        if (!accepted(reply)) return this.fail(entry);
        entry.state = "saved";
        entry.result.resolve(true);
        this.effects.saved(sent);
    }

    private schedule(entry: Entry, delay?: number) {
        entry.state = "waiting";
        const flush = () => {
            entry.timer = undefined;
            void this.send(entry);
        };
        if (delay === undefined) queueMicrotask(flush);
        else entry.timer = setTimeout(flush, delay);
    }

    private handleFailure(entry: Entry, sent: ProgressSave, error: unknown) {
        if (!this.active()) return this.fail(entry);
        const hint = retryHint(error);
        entry.notBefore = this.effects.now() + hint;
        if (hint > MAX_DELAY_MS) return this.fail(entry);
        if (sent !== entry.latest && !hint) return this.schedule(entry);
        if (!transient(error) || entry.retries >= BACKOFF_MS.length)
            return this.fail(entry);
        const delay = Math.max(
            hint,
            BACKOFF_MS[entry.retries] + this.effects.jitter(),
        );
        entry.retries++;
        this.schedule(entry, delay);
    }
}
