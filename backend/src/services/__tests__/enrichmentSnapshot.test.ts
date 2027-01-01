import {
    initialEnrichmentState,
    isCurrentItemPatch,
    readEnrichmentSnapshot,
    updateEnrichmentSnapshot,
    transitionEnrichment,
} from "../enrichmentSnapshot";

const now = "2025-01-15T09:25:00.000Z";
const later = "2025-01-15T09:26:00.000Z";
const initial = initialEnrichmentState(now);

describe("enrichment snapshots", () => {
    it("only treats stand-alone display names as replaceable during concurrent updates", () => {
        expect(isCurrentItemPatch({ artists: { current: "one" } })).toBe(true);
        expect(isCurrentItemPatch({ tracks: { current: "two" } })).toBe(true);
        expect(
            isCurrentItemPatch({
                status: "running",
                artists: { current: "one" },
            }),
        ).toBe(false);
        expect(
            isCurrentItemPatch({
                tracks: { ...initial.tracks, current: "title" },
            }),
        ).toBe(false);
        expect(isCurrentItemPatch({})).toBe(false);
    });

    it("distinguishes an absent key from invalid stored content", () => {
        expect(readEnrichmentSnapshot(null)).toBeNull();
        expect(readEnrichmentSnapshot(JSON.stringify(initial))).toEqual(
            initial,
        );
    });

    it("reads the podcast phase that a worker of an older release stores", () => {
        const stored = { ...initial, currentPhase: "podcasts" };
        expect(
            readEnrichmentSnapshot(JSON.stringify(stored))?.currentPhase,
        ).toBe("podcasts");
    });

    it.each([
        "",
        "test-private-marker",
        "null",
        "[]",
        "{}",
        JSON.stringify({ ...initial, status: "test-private-marker" }),
        JSON.stringify({ ...initial, lastActivity: "not a date" }),
        JSON.stringify({
            ...initial,
            audio: { ...initial.audio, processing: -1 },
        }),
        JSON.stringify({ ...initial, tracks: { total: 1 } }),
    ])("rejects malformed progress without reflecting its content", (value) => {
        expect(() => readEnrichmentSnapshot(value)).toThrow(
            /^Invalid enrichment state$/,
        );
    });

    it("accepts the worker's current-item-only progress and retains known counters", () => {
        const item = { current: "title" };
        const stored = { ...initial, tracks: item };
        expect(readEnrichmentSnapshot(JSON.stringify(stored))?.tracks).toEqual({
            ...initial.tracks,
            ...item,
        });
        const tracks = { ...initial.tracks, completed: 3, total: 10 };
        const changed = updateEnrichmentSnapshot(
            { ...initial, tracks },
            { tracks: item },
            later,
        );
        expect(changed.tracks).toEqual({ ...tracks, ...item });
        expect(changed.lastActivity).toBe(later);
        expect(
            updateEnrichmentSnapshot(changed, { tracks }, later).tracks,
        ).toEqual(tracks);
    });

    it("filters unrecognized keys and rejects invalid patches before writing", () => {
        const raw = JSON.stringify({
            ...initial,
            privateMarker: "test-private-marker",
        });
        expect(readEnrichmentSnapshot(raw)).toEqual(initial);
        expect(() =>
            updateEnrichmentSnapshot(
                initial,
                { audio: { ...initial.audio, total: -1 } },
                later,
            ),
        ).toThrow(/^Invalid enrichment state$/);
    });
});

describe("enrichment control decisions", () => {
    it("applies controls in order without mutating the observed state", () => {
        const paused = transitionEnrichment(initial, "pause", later);
        expect(paused).toMatchObject({
            status: "paused",
            pausedAt: later,
            lastActivity: later,
        });
        expect(initial.status).toBe("running");
        const resumed = transitionEnrichment(paused, "resume", later);
        expect(resumed.status).toBe("running");
        expect(resumed.pausedAt).toBeUndefined();
        expect(transitionEnrichment(resumed, "stop", later)).toMatchObject({
            status: "stopping",
            stoppedAt: later,
        });
    });

    it("distinguishes pause and resume within the same clock tick", () => {
        const first = transitionEnrichment(initial, "pause", now);
        const second = transitionEnrichment(first, "resume", now);
        expect(Date.parse(first.lastActivity)).toBeGreaterThan(
            Date.parse(initial.lastActivity),
        );
        expect(Date.parse(second.lastActivity)).toBeGreaterThan(
            Date.parse(first.lastActivity),
        );
    });

    it("retains idempotent decisions, invalid transitions and absent-state errors", () => {
        const idle = { ...initial, status: "idle" as const };
        expect(transitionEnrichment(initial, "resume", later)).toBe(initial);
        expect(transitionEnrichment(idle, "stop", later)).toBe(idle);
        expect(() => transitionEnrichment(idle, "pause", later)).toThrow(
            "Cannot pause enrichment in idle state",
        );
        expect(() => transitionEnrichment(idle, "resume", later)).toThrow(
            "Cannot resume enrichment in idle state",
        );
        expect(() => transitionEnrichment(null, "pause", later)).toThrow(
            "No active enrichment to pause",
        );
        expect(() => transitionEnrichment(null, "resume", later)).toThrow(
            "No enrichment state to resume",
        );
        expect(() => transitionEnrichment(null, "stop", later)).toThrow(
            "No active enrichment to stop",
        );
    });
});
