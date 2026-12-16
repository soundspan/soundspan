import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import {
    ListenTogetherSocket,
    type ListenTogetherSocketCallbacks,
} from "../../lib/listen-together-socket";

type AckResponse = {
    ok?: boolean;
    error?: string;
    code?: string;
    transient?: boolean;
    retryable?: boolean;
    retryAfterMs?: number;
};

type EmitRecord = {
    event: string;
    payload: unknown;
};

const originalSetTimeout = globalThis.setTimeout;
const originalRandom = Math.random;
let scheduledDelaysMs: number[] = [];

function installImmediateTimerMock(): void {
    scheduledDelaysMs = [];
    Math.random = () => 0;
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = ((
        callback: (...args: unknown[]) => void,
        delay?: number,
    ) => {
        scheduledDelaysMs.push(Number(delay ?? 0));
        callback();
        return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
}

function restoreTimerMock(): void {
    Math.random = originalRandom;
    (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout =
        originalSetTimeout;
}

const noop = () => undefined;
const callbacks: ListenTogetherSocketCallbacks = {
    onGroupState: noop,
    onPlaybackDelta: noop,
    onQueueDelta: noop,
    onWaiting: noop,
    onPlayAt: noop,
    onMemberJoined: noop,
    onMemberLeft: noop,
    onGroupEnded: noop,
    onConnect: noop,
    onDisconnect: noop,
    onError: noop,
};

function createSocketWithAckSequence(
    sequence: (AckResponse | undefined)[],
    overrides: Partial<ListenTogetherSocketCallbacks> = {},
) {
    const emits: EmitRecord[] = [];
    const handlers = new Map<string, (payload?: unknown) => void>();
    const socket = {
        connected: true,
        io: { on: noop },
        on: (event: string, handler: (payload?: unknown) => void) =>
            handlers.set(event, handler),
        removeAllListeners: () => handlers.clear(),
        disconnect: noop,
        emit: (event: string, ...args: unknown[]) => {
            const ack = args.pop();
            assert.ok(typeof ack === "function");
            if (event === "lt-ping") return ack({ serverTime: 0 });
            emits.push({ event, payload: args[0] });
            ack(sequence.shift());
        },
    };
    const socketClient = new ListenTogetherSocket({
        createSocket: (() => socket) as never,
        getToken: () => "test",
        now: () => 0,
        setInterval: (() => 0) as never,
        clearInterval: noop,
    });
    const connect = () => socketClient.connect({ ...callbacks, ...overrides });
    connect();
    return { socketClient, emits, handlers, connect };
}

beforeEach(() => {
    installImmediateTimerMock();
});

afterEach(() => {
    restoreTimerMock();
});

const conflict: AckResponse = {
    error: "lock conflict",
    code: "CONFLICT",
    transient: true,
    retryable: true,
    retryAfterMs: 120,
};

test("a delayed seek cannot follow the listener into a different group", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([{}, conflict]);
    await socketClient.joinGroup("first");
    const seek = socketClient.seek(1337);
    const joined = socketClient.joinGroup("second");
    await assert.rejects(seek, /lock conflict/);
    await joined;
    assert.deepEqual(
        emits.map(({ event }) => event),
        ["join-group", "playback", "join-group"],
    );
    assert.equal(socketClient.activeGroupId, "second");
});

test("leaving and rejoining the same group cancels a conflicted skip", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([{}, conflict]);
    await socketClient.joinGroup("same");
    const skip = socketClient.next();
    const left = socketClient.leaveGroup();
    const joined = socketClient.joinGroup("same");
    await assert.rejects(skip, /lock conflict/);
    await Promise.all([left, joined]);
    assert.equal(emits.filter(({ event }) => event === "playback").length, 1);
});

test("refreshing the same membership keeps a conflicted seek eligible for retry", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([{}, conflict]);
    await socketClient.joinGroup("same");
    await Promise.all([socketClient.seek(500), socketClient.joinGroup("same")]);
    assert.equal(emits.filter(({ event }) => event === "playback").length, 2);
});

test("seek retries transient conflicts with bounded backoff and succeeds", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([
        {
            error: "lock conflict",
            code: "CONFLICT",
            transient: true,
            retryable: true,
            retryAfterMs: 120,
        },
        {
            error: "lock conflict",
            code: "CONFLICT",
            transient: true,
            retryable: true,
            retryAfterMs: 120,
        },
        { ok: true },
    ]);

    await socketClient.seek(1337);

    assert.equal(emits.length, 3);
    assert.equal(
        emits.every(
            (entry) =>
                entry.event === "playback" &&
                JSON.stringify(entry.payload) ===
                    JSON.stringify({ action: "seek", positionMs: 1337 }),
        ),
        true,
    );
    assert.deepEqual(scheduledDelaysMs, [120, 120]);
});

test("joinGroup retries transient lock conflicts with bounded backoff", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([
        {
            error: "lock conflict",
            code: "CONFLICT",
            transient: true,
            retryable: true,
            retryAfterMs: 90,
        },
        { ok: true },
    ]);

    await socketClient.joinGroup("group-retry");

    assert.deepEqual(emits, [
        {
            event: "join-group",
            payload: { groupId: "group-retry" },
        },
        {
            event: "join-group",
            payload: { groupId: "group-retry" },
        },
    ]);
    assert.deepEqual(scheduledDelaysMs, [90]);
});

test("joinGroup stops after the transient conflict retry budget", async () => {
    const transientConflictAck: AckResponse = {
        error: "Another group update is in progress. Please retry.",
        code: "CONFLICT",
        transient: true,
        retryable: true,
        retryAfterMs: 75,
    };
    const { socketClient, emits } = createSocketWithAckSequence([
        transientConflictAck,
        transientConflictAck,
        transientConflictAck,
        transientConflictAck,
    ]);

    await assert.rejects(
        socketClient.joinGroup("group-budget"),
        /Another group update is in progress. Please retry./,
    );

    assert.equal(emits.length, 4);
    assert.equal(
        emits.every(
            (entry) =>
                entry.event === "join-group" &&
                JSON.stringify(entry.payload) ===
                    JSON.stringify({ groupId: "group-budget" }),
        ),
        true,
    );
    assert.deepEqual(scheduledDelaysMs, [75, 120, 240]);
});

test("membership revocation clears the socket group before notifying the client", async () => {
    let revoked: string | null = null;
    const { socketClient, handlers } = createSocketWithAckSequence([], {
        onMembershipRevoked: (event) => {
            assert.equal(socketClient.activeGroupId, null);
            revoked = event.groupId;
        },
    });
    await socketClient.joinGroup("group-revoked");
    handlers.get("group:membership-revoked")?.({ groupId: "group-revoked" });
    assert.equal(revoked, "group-revoked");
    assert.equal(socketClient.activeGroupId, null);
});

test("a stale revocation leaves the current membership and pending playback intact", async () => {
    const { socketClient, handlers, emits } = createSocketWithAckSequence(
        [{}, conflict],
        {
            onMembershipRevoked: () => false,
        },
    );
    await socketClient.joinGroup("group");
    const seek = socketClient.seek(100);
    handlers.get("group:membership-revoked")?.({ groupId: "group" });
    await seek;
    assert.equal(socketClient.activeGroupId, "group");
    assert.equal(emits.filter(({ event }) => event === "playback").length, 2);
});

test("reconnect reports a final rejoin rejection without a floating promise", async () => {
    const reported = Promise.withResolvers<Error>();
    let resyncRequests = 0;
    const { socketClient, emits, handlers } = createSocketWithAckSequence(
        [{}, conflict, conflict, conflict, conflict],
        {
            onRejoinFailed: () => {
                resyncRequests += 1;
            },
            onError: reported.resolve,
        },
    );
    await socketClient.joinGroup("group");
    handlers.get("connect")?.();
    assert.equal((await reported.promise).message, "lock conflict");
    assert.equal(emits.length, 5);
    assert.equal(resyncRequests, 1);
});

test("a failed rejoin cannot retry or report an error to the replacement listener", async () => {
    const reported: Error[] = [];
    const { socketClient, emits, handlers, connect } =
        createSocketWithAckSequence([{}, conflict], {
            onError: (error) => reported.push(error),
            onRejoinFailed: (error) => reported.push(error),
        });
    await socketClient.joinGroup("same");
    handlers.get("connect")?.();
    socketClient.disconnect();
    connect();
    await socketClient.joinGroup("same");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reported, []);
    assert.equal(emits.length, 3);
});

test("reconnect rejoin reports a withheld acknowledgement within the timeout bound", async () => {
    const handlers = new Map<string, () => void>();
    const timers = new Map<number, { callback: () => void; delayMs: number }>();
    let nextTimerId = 1;
    const fakeSocket = {
        connected: true,
        auth: {},
        connect: () => undefined,
        disconnect: () => undefined,
        removeAllListeners: () => undefined,
        on: (event: string, handler: () => void) => {
            handlers.set(event, handler);
        },
        io: { on: () => undefined },
        emit: (
            event: string,
            payloadOrAck: unknown,
            maybeAck?: (response: AckResponse) => void,
        ) => {
            const ack =
                typeof payloadOrAck === "function"
                    ? (payloadOrAck as (response: AckResponse) => void)
                    : maybeAck;
            if (event === "lt-ping") {
                ack?.({ serverTime: 0 } as AckResponse);
            }
            // Deliberately withhold the join-group acknowledgement.
        },
    };
    const socketClient = new ListenTogetherSocket({
        createSocket: (() => fakeSocket) as never,
        getToken: () => "token",
        now: () => 0,
        setInterval: (() => 0) as never,
        clearInterval: () => undefined,
        setTimeout: (callback, delayMs) => {
            const timerId = nextTimerId;
            nextTimerId += 1;
            timers.set(timerId, { callback, delayMs });
            return timerId as unknown as ReturnType<typeof setTimeout>;
        },
        clearTimeout: (handle) => {
            timers.delete(Number(handle));
        },
    });
    await assert.rejects(
        socketClient.joinGroup("group-timeout"),
        /Not connected/,
    );
    const reportedErrors: Error[] = [];
    let rejoinFailures = 0;

    socketClient.connect({
        onGroupState: () => undefined,
        onPlaybackDelta: () => undefined,
        onQueueDelta: () => undefined,
        onWaiting: () => undefined,
        onPlayAt: () => undefined,
        onMemberJoined: () => undefined,
        onMemberLeft: () => undefined,
        onGroupEnded: () => undefined,
        onConnect: () => undefined,
        onDisconnect: () => undefined,
        onRejoinFailed: () => {
            rejoinFailures += 1;
        },
        onError: (error) => {
            reportedErrors.push(error);
        },
    });
    handlers.get("connect")?.();

    const ackTimer = [...timers.values()].find(({ delayMs }) => delayMs > 0);
    assert.ok(ackTimer);
    assert.ok(ackTimer.delayMs <= 5_000);
    ackTimer.callback();
    for (let turn = 0; turn < 10 && reportedErrors.length === 0; turn += 1) {
        await Promise.resolve();
    }

    assert.equal(rejoinFailures, 1);
    assert.match(
        reportedErrors[0]?.message ?? "",
        /acknowledgement timed out/i,
    );
    assert.equal(timers.size, 0);
});

test("seek does not retry non-conflict errors", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([
        {
            error: "Only host can control playback",
            code: "NOT_ALLOWED",
            transient: false,
            retryable: false,
        },
    ]);

    await assert.rejects(
        socketClient.seek(5000),
        /Only host can control playback/,
    );

    assert.equal(emits.length, 1);
    assert.deepEqual(scheduledDelaysMs, []);
});

test("seek includes an applied state version when supplied", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([{ ok: true }]);

    await socketClient.seek(5000, 17);

    assert.deepEqual(emits, [
        {
            event: "playback",
            payload: { action: "seek", positionMs: 5000, stateVersion: 17 },
        },
    ]);
});

test("next/previous/setTrack emit playback actions and accept empty ack payloads", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([]);
    await socketClient.next();
    await socketClient.previous();
    await socketClient.setTrack(7);

    assert.deepEqual(emits, [
        { event: "playback", payload: { action: "next" } },
        { event: "playback", payload: { action: "previous" } },
        { event: "playback", payload: { action: "set-track", index: 7 } },
    ]);
});

test("next retries transient conflicts without retryAfterMs using exponential baseline", async () => {
    const { socketClient, emits } = createSocketWithAckSequence([
        {
            error: "lock conflict",
            code: "CONFLICT",
            transient: true,
            retryable: true,
        },
        { ok: true },
    ]);

    await socketClient.next();

    assert.equal(emits.length, 2);
    assert.deepEqual(scheduledDelaysMs, [60]);
});

test("createAckError uses default message when server omits error text", () => {
    const socketClient = new ListenTogetherSocket() as unknown as {
        createAckError: (response: AckResponse) => Error & { code?: string };
    };

    const err = socketClient.createAckError({
        code: "NOT_ALLOWED",
        transient: false,
        retryable: false,
    });

    assert.equal(err.message, "Listen Together request failed");
    assert.equal(err.code, "NOT_ALLOWED");
});

test("reportReady exhausts retry budget and fails deterministically", async () => {
    const transientConflictAck: AckResponse = {
        error: "Another group update is in progress. Please retry.",
        code: "CONFLICT",
        transient: true,
        retryable: true,
        retryAfterMs: 80,
    };

    const { socketClient, emits } = createSocketWithAckSequence([
        transientConflictAck,
        transientConflictAck,
        transientConflictAck,
        transientConflictAck,
    ]);

    await assert.rejects(
        socketClient.reportReady(),
        /Another group update is in progress. Please retry./,
    );

    assert.equal(emits.length, 4);
    assert.equal(
        emits.every((entry) => entry.event === "ready"),
        true,
    );
    assert.deepEqual(scheduledDelaysMs, [80, 120, 240]);
});
