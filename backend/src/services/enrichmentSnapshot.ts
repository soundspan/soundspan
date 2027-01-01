import { z } from "zod";
import type { EnrichmentCommand } from "./enrichmentCommit";

const count = z.int().nonnegative();
const time = z.iso.datetime();
const counters = z.object({ total: count, completed: count, failed: count });
const item = z.strictObject({ current: z.string() });
const progress = counters.extend({ current: z.string().optional() });
// During a batch, older workers write only the current name. Use the same
// counter defaults as initialization until the next complete progress report.
const storedProgress = z.union([
    progress,
    item.transform(({ current }) => ({
        total: 0,
        completed: 0,
        failed: 0,
        current,
    })),
]);

const snapshot = z.object({
    status: z.enum(["idle", "running", "paused", "stopping"]),
    startedAt: time.optional(),
    pausedAt: time.optional(),
    stoppedAt: time.optional(),
    // Workers of an older release still store "podcasts" during a rolling update.
    currentPhase: z
        .enum(["artists", "tracks", "audio", "vibe", "podcasts"])
        .nullable(),
    lastActivity: time,
    completionNotificationSent: z.boolean().optional(),
    coreCacheCleared: z.boolean().optional(),
    fullCacheCleared: z.boolean().optional(),
    pendingMoodBucketBackfill: z.boolean().optional(),
    moodBucketBackfillInProgress: z.boolean().optional(),
    stoppingInfo: z
        .object({
            phase: z.string(),
            currentItem: z.string(),
            itemsRemaining: count,
        })
        .optional(),
    artists: storedProgress,
    tracks: storedProgress,
    audio: counters.extend({ processing: count }),
});

/** Progress and control fields shared by the API and workers. */
export type EnrichmentState = z.infer<typeof snapshot>;

/** A progress update may carry just the item that a worker is processing. */
export type EnrichmentPatch = Partial<
    Omit<EnrichmentState, "artists" | "tracks">
> & {
    artists?: z.input<typeof storedProgress>;
    tracks?: z.input<typeof storedProgress>;
};

/** Stored data failed parsing or validation. Never include its contents. */
export class InvalidEnrichmentSnapshot extends Error {
    constructor() {
        super("Invalid enrichment state");
    }
}

function checkedState(data: unknown): EnrichmentState {
    const parsed = snapshot.safeParse(data);
    if (!parsed.success) throw new InvalidEnrichmentSnapshot();
    return parsed.data;
}

/** Parse only recognized fields. Keep the stored payload out of error messages. */
export function readEnrichmentSnapshot(
    raw: string | null,
): EnrichmentState | null {
    if (raw === null) return null;
    let data: unknown;
    try {
        data = JSON.parse(raw);
    } catch {
        throw new InvalidEnrichmentSnapshot();
    }
    return checkedState(data);
}

/** Create fresh counters and completion markers for a new cycle. */
export function initialEnrichmentState(at: string): EnrichmentState {
    return checkedState({
        status: "running",
        startedAt: at,
        currentPhase: "artists",
        lastActivity: at,
        completionNotificationSent: false,
        coreCacheCleared: false,
        fullCacheCleared: false,
        pendingMoodBucketBackfill: false,
        moodBucketBackfillInProgress: false,
        artists: { total: 0, completed: 0, failed: 0 },
        tracks: { total: 0, completed: 0, failed: 0 },
        audio: { total: 0, completed: 0, failed: 0, processing: 0 },
    });
}

const currentItem = z.union([
    z.strictObject({ artists: item }),
    z.strictObject({ tracks: item }),
]);

/** Only a progress label can yield to another worker in the same batch. */
export function isCurrentItemPatch(patch: EnrichmentPatch): boolean {
    return currentItem.safeParse(patch).success;
}

function updateItem(
    current: EnrichmentState["artists"],
    change: EnrichmentPatch["artists"],
) {
    if (change === undefined) return current;
    return item.safeParse(change).success ? { ...current, ...change } : change;
}

/** Keep the serialized snapshot distinct across controls in the same clock tick. */
export function updateEnrichmentSnapshot(
    state: EnrichmentState,
    patch: EnrichmentPatch,
    at: string,
): EnrichmentState {
    const tick = Math.max(Date.parse(at), Date.parse(state.lastActivity) + 1);
    if (!Number.isFinite(tick)) throw new Error("Invalid enrichment state");
    return checkedState({
        ...state,
        ...patch,
        artists: updateItem(state.artists, patch.artists),
        tracks: updateItem(state.tracks, patch.tracks),
        lastActivity: new Date(tick).toISOString(),
    });
}

function controlPatch(
    status: EnrichmentState["status"],
    command: EnrichmentCommand,
    at: string,
): EnrichmentPatch | null {
    if (command === "stop") {
        return status === "idle" ? null : { status: "stopping", stoppedAt: at };
    }
    if (command === "resume" && status === "running") return null;
    if (command === "resume" && status === "paused")
        return { status: "running", pausedAt: undefined };
    if (command === "pause" && status === "running")
        return { status: "paused", pausedAt: at };
    throw new Error(`Cannot ${command} enrichment in ${status} state`);
}

/** Decide on one observed snapshot. Return the same object for a no-op. */
export function transitionEnrichment(
    state: EnrichmentState | null,
    command: EnrichmentCommand,
    at: string,
): EnrichmentState {
    if (!state) {
        if (command === "resume")
            throw new Error("No enrichment state to resume");
        throw new Error(`No active enrichment to ${command}`);
    }
    const patch = controlPatch(state.status, command, at);
    return patch ? updateEnrichmentSnapshot(state, patch, at) : state;
}
