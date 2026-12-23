import assert from "node:assert/strict";
import test from "node:test";
import type { HeardPlay } from "../../lib/audio/playRecorder";
import {
    createOutboxTransport,
    PlayOutbox,
} from "../../lib/deviceLibrary/playOutbox";
import type { QueuedPlay } from "../../lib/deviceLibrary/types";
import {
    makeProfile,
    MemoryDeviceStorage,
    SCOPE,
} from "../fixtures/deviceLibrary";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const OWNER = { scope: SCOPE, profileId: "profile" };
const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });
const rejection = () =>
    Object.assign(httpError(401), { data: { code: "AUTH_REQUIRED" } });
const refusal = (status: number) =>
    Object.assign(httpError(status), { data: { code: "PLAY_REFUSED" } });
const heard = (playId: string, ageMs = 0): HeardPlay => ({
    playId,
    startedAt: new Date(NOW - ageMs),
    track: { trackId: playId },
});

function setUp() {
    const storage = new MemoryDeviceStorage();
    storage.profiles.set(SCOPE, makeProfile());
    const server = new Map<string, boolean>();
    const log: string[] = [];
    const context = {
        storage,
        server,
        log,
        scope: SCOPE as string | null,
        isOffline: true,
        dropped: 0,
        scheduled: [] as (() => void)[],
        deliver: async (play: QueuedPlay): Promise<unknown> => {
            log.push(play.playId);
            const wasCompleted = server.get(play.playId) ?? false;
            return server.set(play.playId, wasCompleted || play.completed);
        },
    };
    const outbox = new PlayOutbox({
        storage,
        getOwner: () =>
            context.scope ? { ...OWNER, scope: context.scope } : null,
        isServerUnreachable: () => context.isOffline,
        deliver: (play) => context.deliver(play),
        withLock: (_scope, work) => work(),
        schedule: (work) => context.scheduled.push(work),
        now: () => NOW,
        onDropped: (count) => (context.dropped += count),
        onFailure: () => log.push("failure"),
    });
    return Object.assign(context, { outbox });
}

test("offline plays are sent once, in order, even when delivery repeats", async () => {
    const context = setUp();
    const { outbox, server, log, storage } = context;
    await outbox.add(OWNER, heard("second", 1_000), false);
    await outbox.add(OWNER, heard("first", 2_000), true);
    assert.equal(await outbox.complete("second"), true);
    await outbox.flush();
    assert.deepEqual(log, []);

    context.isOffline = false;
    await Promise.all([outbox.flush(), outbox.flush()]);
    await outbox.flush();
    assert.deepEqual(log, ["first", "second"]);
    assert.deepEqual([...server.values()], [true, true]);
    assert.equal(storage.plays.size, 0);
});

test("a response that got lost does not lose or double a play", async () => {
    const context = setUp();
    const { outbox, server, storage, deliver } = context;
    await outbox.add(OWNER, heard("one"), false);
    await outbox.add(OWNER, heard("two"), false);
    context.isOffline = false;
    context.deliver = async (play) => {
        await deliver(play);
        throw new TypeError("Failed to fetch");
    };
    await outbox.flush();
    assert.equal(storage.plays.size, 2);
    assert.equal(context.scheduled.length, 1);
    context.deliver = deliver;
    await outbox.flush();
    assert.equal(server.size, 2);
    assert.equal(storage.plays.size, 0);
});

test("a play that finishes during its delivery is sent again as finished", async () => {
    const context = setUp();
    const { outbox, server, deliver } = context;
    await outbox.add(OWNER, heard("one"), false);
    context.isOffline = false;
    context.deliver = async (play) => {
        context.deliver = deliver;
        await outbox.complete("one");
        return deliver(play);
    };
    await outbox.flush();
    assert.equal(server.get("one"), false);
    assert.equal(context.scheduled.length, 1);
    await outbox.flush();
    assert.equal(server.get("one"), true);
});

test("old and refused plays are dropped with a notice", async () => {
    const context = setUp();
    const { outbox, deliver, storage, server } = context;
    await outbox.add(OWNER, heard("old", 31 * DAY), true);
    await outbox.add(OWNER, heard("refused", 2), true);
    await outbox.add(OWNER, heard("fine", 1), true);
    context.isOffline = false;
    context.deliver = async (play) => {
        if (play.playId === "refused") throw refusal(404);
        return deliver(play);
    };
    await outbox.flush();
    assert.deepEqual([...server.keys()], ["fine"]);
    assert.equal(context.dropped, 2);
    assert.equal(storage.plays.size, 0);
});

test("a gateway that denies a play does not cost it", async () => {
    for (const status of [400, 401, 403, 404]) {
        const context = setUp();
        const { outbox, deliver, storage, server } = context;
        await outbox.add(OWNER, heard("one"), true);
        context.isOffline = false;
        context.deliver = async () => {
            throw httpError(status);
        };
        await outbox.flush();
        assert.equal(storage.plays.size, 1, `HTTP ${status}`);
        assert.equal(context.scheduled.length, 1);
        assert.equal(context.dropped, 0);
        context.deliver = deliver;
        await outbox.flush();
        assert.equal(server.get("one"), true);
    }
});

test("a rejected session keeps the plays for the next sign-in", async () => {
    const context = setUp();
    await context.outbox.add(OWNER, heard("one"), true);
    context.isOffline = false;
    context.deliver = async () => {
        throw rejection();
    };
    await context.outbox.flush();
    assert.equal(context.storage.plays.size, 1);
    assert.equal(context.dropped, 0);
});

function setUpTransport(context: ReturnType<typeof setUp>) {
    const calls: string[] = [];
    let failure: Error | null = null;
    const call = (name: string) => async (play: HeardPlay) => {
        calls.push(`${name} ${play.playId}`);
        if (failure) throw failure;
    };
    const transport = createOutboxTransport(
        {
            start: call("start"),
            complete: call("complete"),
            recordCompleted: call("record"),
        },
        context.outbox,
        () => context.isOffline,
    );
    const failWith = (error: Error | null) => (failure = error);
    return { transport, calls, failWith };
}

test("the transport skips the server offline and uses it online", async () => {
    const context = setUp();
    const { transport, calls } = setUpTransport(context);
    await transport.start(heard("one"), false);
    await transport.complete(heard("one"));
    assert.deepEqual(calls, []);
    assert.equal(context.storage.plays.get("one")?.completed, true);

    context.isOffline = false;
    await transport.start(heard("two"), false);
    await transport.complete(heard("two"));
    assert.deepEqual(calls, ["start two", "complete two"]);
});

test("a connection that breaks during a report keeps the play", async () => {
    const context = setUp();
    context.isOffline = false;
    const { transport, failWith } = setUpTransport(context);
    await transport.start(heard("one"), false);
    failWith(new TypeError("Failed to fetch"));
    await transport.complete(heard("one"));
    assert.equal(context.storage.plays.get("one")?.completed, true);
    failWith(refusal(400));
    await assert.rejects(transport.start(heard("two"), false), { status: 400 });
});

test("a play deleted from the history while it ran does not return", async () => {
    const context = setUp();
    context.isOffline = false;
    const { transport, failWith } = setUpTransport(context);
    await transport.start(heard("one"), false);
    failWith(refusal(404));
    await assert.rejects(transport.complete(heard("one")), { status: 404 });
    await context.outbox.flush();
    assert.equal(context.storage.plays.size, 0);
    assert.equal(context.server.size, 0);

    // A gateway can answer 404 too. That says nothing about the play.
    await transport.start(heard("two"), false).catch(() => undefined);
    failWith(httpError(404));
    await transport.complete(heard("two"));
    assert.equal(context.storage.plays.get("two")?.completed, true);
});

test("a token that cannot be renewed yet does not cost a play", async () => {
    const context = setUp();
    context.isOffline = false;
    const { transport, failWith } = setUpTransport(context);
    failWith(Object.assign(rejection(), { isRefreshUnavailable: true }));
    await transport.start(heard("one"), false);
    assert.equal(context.scheduled.length, 1);
    await context.outbox.flush();
    assert.deepEqual([...context.server.keys()], ["one"]);
});

test("a play that meets a rejection waits for its own account", async () => {
    const context = setUp();
    context.isOffline = false;
    const { transport, failWith } = setUpTransport(context);
    failWith(rejection());
    const sent = transport.recordCompleted(heard("one"));
    // The rejection locks this account before the play is stored.
    context.scope = "scope-b";
    await sent;
    await context.outbox.flush();
    assert.equal(context.server.size, 0);
    context.scope = SCOPE;
    await context.outbox.flush();
    assert.equal(context.server.get("one"), true);
});

test("a late play cannot return after its account was deleted", async () => {
    const context = setUp();
    context.isOffline = false;
    const { storage, outbox } = context;
    const { transport, failWith } = setUpTransport(context);
    failWith(new TypeError("Failed to fetch"));
    const beforeSignIn = transport.recordCompleted(heard("one"));
    await storage.deleteScope(SCOPE);
    await beforeSignIn;
    assert.equal(storage.plays.size, 0);

    // A new sign-in creates the same scope again, but not the same account data.
    const afterSignIn = transport.recordCompleted(heard("two"));
    storage.profiles.set(SCOPE, makeProfile({ profileId: "next" }));
    await afterSignIn;
    assert.equal(storage.plays.size, 0);
    assert.equal(context.scheduled.length, 0);
    await outbox.flush();
    assert.equal(context.server.size, 0);
});

test("without a device library failures stay with the recorder", async () => {
    const context = setUp();
    context.scope = null;
    const { transport, failWith } = setUpTransport(context);
    failWith(new TypeError("Failed to fetch"));
    await assert.rejects(transport.start(heard("one"), false), TypeError);
});
