import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    createPlayRecorder,
    type HeardPlay,
    type PlayTransport,
} from "../../lib/audio/playRecorder";
import { ApiClientCore } from "../../lib/api/core";
import { WithMedia } from "../../lib/api/media";
import { WithPlays } from "../../lib/api/plays";

GlobalRegistrator.register({ url: "http://localhost/" });
class Client extends WithPlays(WithMedia(ApiClientCore)) {}
const base = "http://soundspan.test";
const track = { trackId: "song-1" };
const UUID_V4 =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

beforeEach(() => localStorage.clear());
after(() => GlobalRegistrator.unregister());

const settle = () => new Promise((resolve) => setImmediate(resolve));
const httpError = (status: number) =>
    Object.assign(new Error("request failed"), { status });

type Call = {
    stage: keyof PlayTransport;
    play: HeardPlay;
    isLate?: boolean;
};

/** Records deliveries. Each stage fails with its queued errors first. */
function createHarness(
    failures: Partial<Record<keyof PlayTransport, unknown[]>> = {},
) {
    const calls: Call[] = [];
    const waits: number[] = [];
    const failed: string[] = [];
    const send =
        (stage: keyof PlayTransport) =>
        async (play: HeardPlay, isLate?: boolean) => {
            calls.push({ stage, play, isLate });
            const error = failures[stage]?.shift();
            if (error) throw error;
        };
    const session = { current: true };
    const recorder = createPlayRecorder({
        transport: {
            start: send("start"),
            complete: send("complete"),
            recordCompleted: send("recordCompleted"),
        },
        captureSession: () => () => session.current,
        onFailure: (stage) => failed.push(stage),
        wait: async (delayMs) => {
            waits.push(delayMs);
        },
    });
    const stages = () => calls.map((call) => call.stage);
    return { recorder, calls, waits, failed, session, stages };
}

test("a retry reuses the play id and a success stops the retries", async () => {
    const harness = createHarness({
        start: [new TypeError("offline"), httpError(503)],
    });

    harness.recorder.begin(track, new Date());
    await settle();

    assert.deepEqual(harness.stages(), ["start", "start", "start"]);
    const ids = new Set(harness.calls.map((call) => call.play.playId));
    assert.equal(ids.size, 1);
    assert.match([...ids][0], UUID_V4);
    assert.ok(harness.waits[1] > harness.waits[0]);
    assert.deepEqual(
        harness.calls.map((call) => call.isLate),
        [false, true, true],
    );
    assert.deepEqual(harness.failed, []);
});

test("delivery stops after three attempts and reports the failure", async () => {
    const offline = () => new TypeError("offline");
    const harness = createHarness({ start: [offline(), offline(), offline()] });

    harness.recorder.begin(track, new Date());
    await settle();

    assert.equal(harness.calls.length, 3);
    assert.deepEqual(harness.failed, ["start"]);
});

test("a rejected play is not retried", async () => {
    const harness = createHarness({ start: [httpError(404)] });

    harness.recorder.begin(track, new Date());
    await settle();

    assert.equal(harness.calls.length, 1);
    assert.deepEqual(harness.failed, ["start"]);
});

test("completion waits for the start and uses the same play", async () => {
    const harness = createHarness({ start: [new TypeError("offline")] });

    harness.recorder.begin(track, new Date())();
    await settle();

    assert.deepEqual(harness.stages(), ["start", "start", "complete"]);
    assert.equal(harness.calls[2].play, harness.calls[0].play);
});

test("a play whose start was lost is recorded when it completes", async () => {
    const offline = () => new TypeError("offline");
    const harness = createHarness({ start: [offline(), offline(), offline()] });

    const complete = harness.recorder.begin(track, new Date());
    await settle();
    complete();
    await settle();

    assert.equal(harness.stages().at(-1), "recordCompleted");
    assert.equal(harness.calls.at(-1)?.play, harness.calls[0].play);
});

test("a start recognized late carries its start time at once", async () => {
    const harness = createHarness();
    const startedAt = new Date(Date.now() - 60_000);

    harness.recorder.begin(track, startedAt);
    await settle();

    assert.equal(harness.calls[0].isLate, true);
    assert.equal(harness.calls[0].play.startedAt, startedAt);
});

test("a play recognized at its end is sent in one retried request", async () => {
    const harness = createHarness({ recordCompleted: [httpError(503)] });
    const startedAt = new Date(Date.now() - 200_000);

    harness.recorder.recordFinished(track, startedAt);
    await settle();

    assert.deepEqual(harness.stages(), ["recordCompleted", "recordCompleted"]);
    assert.equal(harness.calls[0].play.startedAt, startedAt);
    assert.equal(harness.calls[0].play, harness.calls[1].play);
});

test("every play gets its own id, also without a secure context", async (t) => {
    Object.defineProperty(crypto, "randomUUID", {
        configurable: true,
        value: undefined,
    });
    t.after(() => Reflect.deleteProperty(crypto, "randomUUID"));
    const harness = createHarness();

    harness.recorder.begin(track, new Date());
    harness.recorder.begin(track, new Date());
    await settle();

    const [one, two] = harness.calls.map((call) => call.play.playId);
    assert.match(one, UUID_V4);
    assert.match(two, UUID_V4);
    assert.notEqual(one, two);
});

test("signing out cancels pending retries and the completion", async (t) => {
    const client = new Client(base);
    client.setToken("alice", "refresh");
    const requests: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        requests.push(url);
        throw new TypeError("offline");
    });
    t.mock.method(console, "error", () => undefined);
    let resume = () => {};
    const failed: string[] = [];
    const recorder = createPlayRecorder({
        transport: {
            start: ({ playId }) => client.logPlay({ ...track, playId }),
            complete: ({ playId }) => client.completePlay(playId),
            recordCompleted: ({ playId }) =>
                client.logPlay({ ...track, playId, completed: true }),
        },
        captureSession: () => client.captureSession(),
        onFailure: (stage) => failed.push(stage),
        wait: () =>
            new Promise((resolve) => {
                resume = resolve;
            }),
    });

    const complete = recorder.begin(track, new Date());
    await settle();
    const attemptsBefore = requests.length;
    assert.ok(attemptsBefore > 0);
    client.clearToken();
    client.setToken("bob", "refresh");
    resume();
    complete();
    await settle();

    assert.equal(requests.length, attemptsBefore);
    assert.deepEqual(failed, []);
});

test("player stream URLs opt out of server-side play counting", () => {
    const client = new Client(base);
    const path = `${base}/api/library/tracks/song-1/stream`;
    assert.equal(client.getStreamUrl("song-1"), `${path}?recordPlay=client`);
    client.setToken("a b", "refresh");
    assert.equal(
        client.getStreamUrl("song-1"),
        `${path}?recordPlay=client&token=a%20b`,
    );
    assert.equal(client.getStreamUrl("song-1"), client.getStreamUrl("song-1"));
});
