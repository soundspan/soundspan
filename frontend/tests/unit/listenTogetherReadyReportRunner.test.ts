import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
    ListenTogetherReadyReportRunner,
    LT_READY_REPORT_MAX_WAIT_MS,
    LT_READY_REPORT_DELAY_MS,
    LT_READY_REPORT_RETRY_DELAY_MS,
    LT_READY_REPORT_POLL_INTERVAL_MS,
    type ReadyReportRunnerPorts,
    type ReadyReportTarget,
} from "../../lib/listenTogetherReadyReportRunner";
import type { ReadyReportSnapshot } from "../../lib/listenTogetherReadyReport";

interface HarnessOptions {
    snapshot?: Partial<ReadyReportSnapshot>;
    reportReady?: () => Promise<void>;
}

function makeHarness(t: TestContext, options: HarnessOptions = {}) {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const listeners: Array<() => void> = [];
    const reports: number[] = [];
    const recoveries: Array<{ reason: string }> = [];
    let clock = 0;

    const snapshot = (
        target: ReadyReportTarget,
        elapsedMs: number,
    ): ReadyReportSnapshot => ({
        expectedTrackId: target.trackId,
        serverQueuedTrackId: null,
        expectedLocalTrackId: null,
        activeTrackId: "t-1",
        queuedTrackId: null,
        loadedTrackId: "t-1",
        engineDurationSec: 120,
        engineCurrentTimeSec: 0,
        elapsedMs,
        maxWaitMs: LT_READY_REPORT_MAX_WAIT_MS,
        ...options.snapshot,
    });

    const ports: ReadyReportRunnerPorts = {
        engineOn: (listener) => listeners.push(listener),
        engineOff: (listener) => {
            const index = listeners.indexOf(listener);
            if (index >= 0) listeners.splice(index, 1);
        },
        readSnapshot: snapshot,
        reportReady:
            options.reportReady ??
            (async () => {
                reports.push(Date.now());
            }),
        recover: (reason) => {
            recoveries.push({ reason });
        },
        now: () => clock,
    };

    const runner = new ListenTogetherReadyReportRunner(ports);
    t.after(() => runner.cancel());
    return {
        runner,
        listeners,
        reports,
        recoveries,
        advanceClock: (ms: number) => {
            clock += ms;
        },
    };
}

for (const [source, expectedReports] of [
    ["poll", 1],
    ["load", 2],
] as const) {
    test(`a late ${source} rejection cannot restart retired readiness work`, async (t) => {
        const pending = Promise.withResolvers<void>();
        const reportReady = t.mock.fn(async () => {});
        reportReady.mock.mockImplementationOnce(() => pending.promise);
        const { runner, listeners, recoveries } = makeHarness(t, {
            reportReady,
        });
        const target = { currentIndex: 0, trackId: "t-1" };
        runner.begin(target);
        if (source === "load") listeners[0]();
        else t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
        assert.equal(reportReady.mock.callCount(), 1);
        runner.cancel();
        // The second report in the load case belongs to the replacement wait.
        if (source === "load") runner.begin(target);
        pending.reject(new Error("retired group"));
        await Promise.resolve();
        t.mock.timers.tick(LT_READY_REPORT_RETRY_DELAY_MS);
        t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
        assert.equal(reportReady.mock.callCount(), expectedReports);
        assert.deepEqual(recoveries, []);
    });
}

test("a ready snapshot reports after the settle delay and detaches the listener", (t) => {
    const h = makeHarness(t);
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    assert.equal(h.listeners.length, 1, "load listener armed");
    t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
    assert.equal(h.reports.length, 1, "reported once");
    assert.equal(h.listeners.length, 0, "listener detached after report");
});

test("an unready snapshot polls without reporting", (t) => {
    const h = makeHarness(t, { snapshot: { loadedTrackId: null } });
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    t.mock.timers.tick(LT_READY_REPORT_POLL_INTERVAL_MS * 2);
    assert.equal(h.reports.length, 0);
    assert.equal(h.recoveries.length, 0);
});

test("the engine load event is the fast path to reporting", (t) => {
    const h = makeHarness(t, { snapshot: { loadedTrackId: null } });
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    h.listeners[0]?.();
    t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
    assert.equal(h.reports.length, 1, "load event reported immediately");
});

test("timeout without a track match recovers exactly once", (t) => {
    const h = makeHarness(t, {
        snapshot: {
            activeTrackId: "other",
            loadedTrackId: null,
        },
    });
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    h.advanceClock(LT_READY_REPORT_MAX_WAIT_MS + 1);
    t.mock.timers.tick(LT_READY_REPORT_POLL_INTERVAL_MS);
    assert.equal(h.recoveries.length, 1);
    assert.match(h.recoveries[0].reason, /timed out/);
    assert.equal(h.reports.length, 0);
    assert.equal(h.listeners.length, 0, "listener detached on recovery");
});

test("an obsolete track detaches the listener but a matching one does not", (t) => {
    const h = makeHarness(t, { snapshot: { loadedTrackId: null } });
    h.runner.begin({ currentIndex: 2, trackId: "t-2" });
    h.runner.detachLoadListenerIfObsolete(2, "t-2");
    assert.equal(h.listeners.length, 1, "same target keeps the listener");
    h.runner.detachLoadListenerIfObsolete(3, "t-3");
    assert.equal(h.listeners.length, 0, "moved target drops the listener");
});

test("begin cancels the previous wait before starting a new one", (t) => {
    const h = makeHarness(t, { snapshot: { loadedTrackId: null } });
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    h.runner.begin({ currentIndex: 1, trackId: "t-2" });
    assert.equal(h.listeners.length, 1, "only the new wait's listener remains");
});

test("a failed report retries and eventually succeeds", async (t) => {
    let failures = 1;
    const reports: number[] = [];
    const h = makeHarness(t, {
        reportReady: async () => {
            if (failures > 0) {
                failures -= 1;
                throw new Error("transient");
            }
            reports.push(1);
        },
    });
    h.runner.begin({ currentIndex: 0, trackId: "t-1" });
    t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
    await Promise.resolve();
    t.mock.timers.tick(LT_READY_REPORT_RETRY_DELAY_MS);
    t.mock.timers.tick(LT_READY_REPORT_DELAY_MS);
    assert.equal(reports.length, 1, "second attempt succeeded");
});
