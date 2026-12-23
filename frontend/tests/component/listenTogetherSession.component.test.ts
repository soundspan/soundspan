import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import {
    enqueueLatestListenTogetherHostTrackOperation,
    LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY,
    LISTEN_TOGETHER_SESSION_STORAGE_KEY,
    getListenTogetherOptimisticTrackSelectionPolicy,
    resolveListenTogetherFollowerGroupId,
    getListenTogetherSessionSnapshot,
    isListenTogetherActiveOrPending,
    isListenTogetherMembershipPending,
    requestListenTogetherGroupResync,
    setListenTogetherMembershipPending,
    setListenTogetherSessionSnapshot,
    type ListenTogetherSessionSnapshot,
} from "../../lib/listen-together-session";
import {
    listenTogetherSocket,
    type ListenTogetherSocketCallbacks,
} from "../../lib/listen-together-socket";
import { api } from "@/lib/api";
import {
    consumePlaybackAdvanceOrigin,
    isPlaybackAutoRestartSuppressed,
    playbackAdvanceOriginRef,
    setPlaybackAutoRestartSuppressed,
    writePlaybackAdvanceOrigin,
} from "@/lib/audio-engine/playbackAdvanceOrigin";

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type StorageLike = {
    getItem: (key: string) => string | null;
    setItem: (key: string, value: string) => void;
    removeItem: (key: string) => void;
};

type GlobalScope = typeof globalThis & {
    window?: unknown;
    localStorage?: unknown;
};

const globalScope = globalThis as GlobalScope;

let previousWindow: unknown;
let previousLocalStorage: unknown;

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // Best-effort teardown.
    }
});

function installStorage(
    initial?: Record<string, string>,
    options?: {
        throwOnGet?: boolean;
        throwOnSet?: boolean;
        throwOnRemove?: boolean;
    },
) {
    const values = new Map<string, string>(Object.entries(initial ?? {}));
    const storage: StorageLike = {
        getItem: (key) => {
            if (options?.throwOnGet) {
                throw new Error("get blocked");
            }
            return values.get(key) ?? null;
        },
        setItem: (key, value) => {
            if (options?.throwOnSet) {
                throw new Error("set blocked");
            }
            values.set(key, value);
        },
        removeItem: (key) => {
            if (options?.throwOnRemove) {
                throw new Error("remove blocked");
            }
            values.delete(key);
        },
    };

    (globalScope as any).window = {
        localStorage: storage,
    };
    (globalScope as any).localStorage = storage;

    return { values, storage };
}

async function flushMicrotasks(turns: number = 20): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

async function waitFor(
    predicate: () => boolean,
    message: string,
): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate()) {
            return;
        }
        await Promise.resolve();
    }
    throw new Error(message);
}

function clearWindowStorage(): void {
    Reflect.deleteProperty(globalScope, "window");
    Reflect.deleteProperty(globalScope, "localStorage");
}

const snapshot: ListenTogetherSessionSnapshot = {
    groupId: "group-123",
    isHost: true,
    playback: {
        isPlaying: true,
        positionMs: 1200,
        serverTime: 50_000,
        currentIndex: 2,
    },
};

beforeEach(() => {
    previousWindow = globalScope.window;
    previousLocalStorage = globalScope.localStorage;
    listenTogetherSocket.disconnect();
    setListenTogetherSessionSnapshot(null);
    setListenTogetherMembershipPending(false);
    clearWindowStorage();
    playbackAdvanceOriginRef.current = null;
    setPlaybackAutoRestartSuppressed(false);
});

afterEach(() => {
    listenTogetherSocket.disconnect();
    setListenTogetherSessionSnapshot(null);
    setListenTogetherMembershipPending(false);
    playbackAdvanceOriginRef.current = null;
    setPlaybackAutoRestartSuppressed(false);

    if (typeof previousWindow === "undefined") {
        Reflect.deleteProperty(globalScope, "window");
    } else {
        (globalScope as any).window = previousWindow;
    }

    if (typeof previousLocalStorage === "undefined") {
        Reflect.deleteProperty(globalScope, "localStorage");
    } else {
        (globalScope as any).localStorage = previousLocalStorage;
    }
});

test("stores and reads session snapshot from in-memory fallback when window is unavailable", () => {
    setListenTogetherSessionSnapshot(snapshot);

    assert.deepEqual(getListenTogetherSessionSnapshot(), snapshot);

    setListenTogetherSessionSnapshot(null);
    assert.equal(getListenTogetherSessionSnapshot(), null);
});

test("reads from localStorage and clears stale in-memory snapshot on malformed data", () => {
    const { values } = installStorage();

    setListenTogetherSessionSnapshot(snapshot);
    assert.equal(
        values.get(LISTEN_TOGETHER_SESSION_STORAGE_KEY),
        JSON.stringify(snapshot),
    );
    assert.deepEqual(getListenTogetherSessionSnapshot(), snapshot);

    values.set(LISTEN_TOGETHER_SESSION_STORAGE_KEY, "{invalid-json");
    assert.equal(getListenTogetherSessionSnapshot(), null);

    values.set(LISTEN_TOGETHER_SESSION_STORAGE_KEY, JSON.stringify(snapshot));
    assert.deepEqual(getListenTogetherSessionSnapshot(), snapshot);

    values.delete(LISTEN_TOGETHER_SESSION_STORAGE_KEY);
    assert.equal(getListenTogetherSessionSnapshot(), null);
});

test("rejects invalid snapshot payload shapes from storage", () => {
    const { values } = installStorage();

    values.set(
        LISTEN_TOGETHER_SESSION_STORAGE_KEY,
        JSON.stringify({
            groupId: "group-123",
            isHost: "not-boolean",
            playback: {
                isPlaying: true,
                positionMs: 1,
                serverTime: 2,
                currentIndex: 3,
            },
        }),
    );
    assert.equal(getListenTogetherSessionSnapshot(), null);

    setListenTogetherSessionSnapshot(snapshot);
    assert.deepEqual(getListenTogetherSessionSnapshot(), snapshot);
    values.set(
        LISTEN_TOGETHER_SESSION_STORAGE_KEY,
        JSON.stringify({
            groupId: "group-123",
            isHost: true,
            playback: {
                isPlaying: true,
                positionMs: "not-number",
                serverTime: 2,
                currentIndex: 3,
            },
        }),
    );
    assert.equal(getListenTogetherSessionSnapshot(), null);
});

test("falls back to in-memory state when storage APIs throw", () => {
    installStorage(undefined, {
        throwOnGet: true,
        throwOnSet: true,
        throwOnRemove: true,
    });

    assert.doesNotThrow(() => {
        setListenTogetherSessionSnapshot(snapshot);
    });
    assert.deepEqual(getListenTogetherSessionSnapshot(), snapshot);

    assert.doesNotThrow(() => {
        setListenTogetherMembershipPending(true);
    });
    assert.equal(isListenTogetherMembershipPending(), true);

    assert.doesNotThrow(() => {
        setListenTogetherMembershipPending(false);
        setListenTogetherSessionSnapshot(null);
    });
    assert.equal(isListenTogetherMembershipPending(), false);
    assert.equal(getListenTogetherSessionSnapshot(), null);
});

test("tracks membership pending state through storage and active-or-pending helper", () => {
    const { values } = installStorage();

    assert.equal(isListenTogetherMembershipPending(), false);

    setListenTogetherMembershipPending(true);
    assert.equal(
        values.get(LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY),
        "1",
    );
    assert.equal(isListenTogetherMembershipPending(), true);

    setListenTogetherMembershipPending(false);
    assert.equal(
        values.has(LISTEN_TOGETHER_MEMBERSHIP_PENDING_STORAGE_KEY),
        false,
    );
    assert.equal(isListenTogetherMembershipPending(), false);

    setListenTogetherSessionSnapshot(snapshot);
    assert.equal(isListenTogetherActiveOrPending(), true);

    setListenTogetherSessionSnapshot(null);
    setListenTogetherMembershipPending(true);
    assert.equal(isListenTogetherActiveOrPending(), true);

    setListenTogetherMembershipPending(false);
    assert.equal(isListenTogetherActiveOrPending(), false);
});

test("optimistic host track selection policy preserves solo resume and guards remote apply", () => {
    assert.deepEqual(getListenTogetherOptimisticTrackSelectionPolicy(), {
        resetPersistedTrackStartPosition: false,
        guardRemoteApply: true,
    });
});

test("resolveListenTogetherFollowerGroupId returns only follower session groups", () => {
    assert.equal(resolveListenTogetherFollowerGroupId(null), null);
    assert.equal(
        resolveListenTogetherFollowerGroupId({
            ...snapshot,
            isHost: true,
        }),
        null,
    );
    assert.equal(
        resolveListenTogetherFollowerGroupId({
            ...snapshot,
            isHost: false,
            groupId: "group-follower",
        }),
        "group-follower",
    );
});

for (const group of [undefined, "explicit"]) {
    test(`group resync ${group ? "uses the requested group" : "skips an absent target"}`, async (t) => {
        const join = t.mock.method(
            listenTogetherSocket,
            "joinGroup",
            async () => {},
        );
        await requestListenTogetherGroupResync(group);
        assert.deepEqual(
            join.mock.calls.map((call) => call.arguments),
            group ? [[group]] : [],
        );
    });
}

// A join records the target before a connection is available, just as at startup.
async function selectGroup(groupId: string) {
    await assert.rejects(
        listenTogetherSocket.joinGroup(groupId),
        /Not connected/,
    );
}

test("a delayed host retry cannot follow a disconnect and rejoin", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    await selectGroup("shared");
    const next = t.mock.method(listenTogetherSocket, "next", async () => {
        throw Object.assign(new Error("lock conflict"), {
            code: "CONFLICT",
            retryable: true,
        });
    });
    enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
    await flushMicrotasks();
    listenTogetherSocket.disconnect();
    await selectGroup("shared");
    t.mock.timers.tick(120);
    await flushMicrotasks();
    assert.equal(next.mock.callCount(), 1);
});

test("a queued host action stays with the group that enqueued it", async (t) => {
    await selectGroup("first");
    const pending = Promise.withResolvers<void>();
    t.mock.method(listenTogetherSocket, "next", () => pending.promise);
    const previous = t.mock.method(
        listenTogetherSocket,
        "previous",
        async () => {},
    );
    enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
    enqueueLatestListenTogetherHostTrackOperation({ action: "previous" });
    await selectGroup("second");
    pending.resolve();
    await flushMicrotasks();
    assert.equal(previous.mock.callCount(), 0);
});

test("a failed host command cannot resync the replacement group", async (t) => {
    await selectGroup("first");
    const pending = Promise.withResolvers<void>();
    t.mock.method(listenTogetherSocket, "next", () => pending.promise);
    enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
    await selectGroup("second");
    const join = t.mock.method(
        listenTogetherSocket,
        "joinGroup",
        async () => {},
    );
    pending.reject(new Error("connection lost"));
    await flushMicrotasks();
    assert.equal(join.mock.callCount(), 0);
});

for (const [hint, delay] of [
    [73.9, 73],
    [1, 50],
    [undefined, 120],
] as const) {
    test(`host retries wait ${delay} ms for hint ${hint}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        await selectGroup("active");
        const next = t.mock.method(
            listenTogetherSocket,
            "next",
            async () => {},
        );
        next.mock.mockImplementationOnce(async () => {
            throw Object.assign(new Error("conflict"), {
                code: "CONFLICT",
                transient: true,
                retryAfterMs: hint,
            });
        });
        enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
        await flushMicrotasks();
        t.mock.timers.tick(delay - 1);
        assert.equal(next.mock.callCount(), 1);
        t.mock.timers.tick(1);
        await flushMicrotasks();
        assert.equal(next.mock.callCount(), 2);
    });
}

test("host track conflict retries are skipped without an active group", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const next = t.mock.method(listenTogetherSocket, "next", async () => {
        throw Object.assign(new Error("conflict"), {
            code: "CONFLICT",
            transient: true,
            retryable: true,
        });
    });
    enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
    await flushMicrotasks();
    t.mock.timers.runAll();
    await flushMicrotasks();
    assert.equal(next.mock.callCount(), 1);
});

test("host track operation failures trigger group resync", async (t) => {
    await selectGroup("active");
    t.mock.method(listenTogetherSocket, "previous", async () => {
        throw new Error("forced failure");
    });
    const join = t.mock.method(
        listenTogetherSocket,
        "joinGroup",
        async () => {},
    );
    enqueueLatestListenTogetherHostTrackOperation({ action: "previous" });
    await flushMicrotasks();
    assert.deepEqual(
        join.mock.calls.map((call) => call.arguments),
        [["active"]],
    );
});

test("a failed resync leaves the host able to select another track", async (t) => {
    await selectGroup("active");
    t.mock.method(listenTogetherSocket, "setTrack", async () => {
        throw new Error("forced failure");
    });
    const join = t.mock.method(listenTogetherSocket, "joinGroup", async () => {
        throw new Error("join failed");
    });
    const next = t.mock.method(listenTogetherSocket, "next", async () => {});
    enqueueLatestListenTogetherHostTrackOperation({
        action: "set-track",
        index: 7,
    });
    await flushMicrotasks();
    assert.equal(join.mock.callCount(), 1);
    enqueueLatestListenTogetherHostTrackOperation({ action: "next" });
    await flushMicrotasks();
    assert.equal(next.mock.callCount(), 1);
});

type MockTrack = {
    id: string;
    title: string;
    duration: number;
    artist: { id: string; name: string };
    album: { id: string; title: string; coverArt: string | null };
    mediaSource?: "local" | "tidal" | "youtube";
    streamSource?: "tidal" | "youtube" | "youtube-direct";
    youtubeVideoId?: string;
};

type MockGroupSnapshot = {
    id: string;
    name: string;
    joinCode: string;
    groupType: "host-follower";
    visibility: "private";
    isActive: boolean;
    hostUserId: string;
    syncState: "playing" | "waiting";
    membershipVersion?: number;
    playback: {
        queue: MockTrack[];
        currentIndex: number;
        isPlaying: boolean;
        positionMs: number;
        serverTime: number;
        stateVersion: number;
        trackId: string | null;
    };
    members: Array<{
        userId: string;
        username: string;
        isHost: boolean;
        joinedAt: string;
        isConnected: boolean;
    }>;
};

const providerAuthState = {
    userId: "host-id",
};
const providerApiState: { group: MockGroupSnapshot | null } = {
    group: null,
};
const providerSocketState = {
    callbacks: null as ListenTogetherSocketCallbacks | null,
    joinGroupCalls: [] as string[],
    joinGroupImplementation: null as
        ((groupId: string) => Promise<void>) | null,
    seekCalls: [] as number[],
    seekStateVersions: [] as Array<number | undefined>,
    reportReadyCalls: 0,
    disconnectCalls: 0,
};
const providerEngineState = {
    currentTime: 0,
    duration: 180,
    playing: false,
    reloadCalls: 0,
    listeners: new Map<string, Set<() => void>>(),
};
const providerControlCalls = {
    seek: [] as number[],
    resume: 0,
    resumeOptions: [] as unknown[],
    pause: 0,
};
const providerAudioState = {
    queue: [] as MockTrack[],
    currentIndex: 0,
    currentTrack: null as MockTrack | null,
    playbackType: "track",
    setPlaybackType: (value: string) => {
        providerAudioState.playbackType = value;
    },
    setQueue: (queue: MockTrack[]) => {
        providerAudioState.queue = queue;
    },
    setCurrentIndex: (index: number) => {
        providerAudioState.currentIndex = index;
        providerAudioStateCalls.currentIndex.push(index);
    },
    selectQueueIndex: (index: number) => {
        providerAudioState.setCurrentIndex(index);
        providerAudioStateCalls.selectedIndex.push(index);
    },
    setCurrentTrack: (track: MockTrack | null) => {
        providerAudioState.currentTrack = track;
        providerAudioStateCalls.currentTrack.push(track);
    },
    setCurrentAudiobook: () => undefined,
    setCurrentPodcast: () => undefined,
    setIsShuffle: () => undefined,
    setVibeMode: () => undefined,
};
const providerAudioStateCalls = {
    currentIndex: [] as number[],
    selectedIndex: [] as number[],
    currentTrack: [] as Array<MockTrack | null>,
};

const providerPlaybackEngine = {
    on: (event: string, listener: () => void) => {
        const listeners =
            providerEngineState.listeners.get(event) ?? new Set<() => void>();
        listeners.add(listener);
        providerEngineState.listeners.set(event, listeners);
    },
    off: (event: string, listener: () => void) => {
        providerEngineState.listeners.get(event)?.delete(listener);
    },
    getCurrentTime: () => providerEngineState.currentTime,
    getDuration: () => providerEngineState.duration,
    isPlaying: () => providerEngineState.playing,
    reload: () => {
        providerEngineState.reloadCalls += 1;
    },
};

const providerControls = {
    seek: (positionSec: number) => {
        providerControlCalls.seek.push(positionSec);
        providerEngineState.currentTime = positionSec;
    },
    resume: (options?: unknown) => {
        providerControlCalls.resume += 1;
        providerControlCalls.resumeOptions.push(options);
        providerEngineState.playing = true;
    },
    pause: () => {
        providerControlCalls.pause += 1;
        providerEngineState.playing = false;
    },
};

type ProviderSocketStub = {
    isConnected: boolean;
    probeRoute: typeof listenTogetherSocket.probeRoute;
    connect: typeof listenTogetherSocket.connect;
    disconnect: typeof listenTogetherSocket.disconnect;
    joinGroup: typeof listenTogetherSocket.joinGroup;
    reportReady: typeof listenTogetherSocket.reportReady;
    play: typeof listenTogetherSocket.play;
    pause: typeof listenTogetherSocket.pause;
    seek: typeof listenTogetherSocket.seek;
    next: typeof listenTogetherSocket.next;
    previous: typeof listenTogetherSocket.previous;
    setTrack: typeof listenTogetherSocket.setTrack;
    addToQueue: typeof listenTogetherSocket.addToQueue;
    removeFromQueue: typeof listenTogetherSocket.removeFromQueue;
    clearQueue: typeof listenTogetherSocket.clearQueue;
};

const providerSocket: ProviderSocketStub = {
    isConnected: false,
    probeRoute: async () => ({ ok: true }),
    connect: (callbacks) => {
        providerSocketState.callbacks = callbacks;
    },
    disconnect: () => {
        providerSocket.isConnected = false;
        providerSocketState.disconnectCalls += 1;
    },
    joinGroup: async (groupId: string) => {
        providerSocketState.joinGroupCalls.push(groupId);
        await providerSocketState.joinGroupImplementation?.(groupId);
    },
    reportReady: async () => {
        providerSocketState.reportReadyCalls += 1;
    },
    play: async () => undefined,
    pause: async () => undefined,
    seek: async (positionMs: number, stateVersion?: number) => {
        providerSocketState.seekCalls.push(positionMs);
        providerSocketState.seekStateVersions.push(stateVersion);
    },
    next: async () => undefined,
    previous: async () => undefined,
    setTrack: async () => undefined,
    addToQueue: async (tracks) => ({
        acceptedCount: tracks.length,
        skippedCount: 0,
        truncated: false,
    }),
    removeFromQueue: async () => undefined,
    clearQueue: async () => undefined,
};

mock.module("@/lib/auth-context", {
    namedExports: {
        useAuth: () => ({
            isAuthenticated: true,
            user: { id: providerAuthState.userId },
        }),
    },
});
mock.module("@/lib/audio-state-context", {
    namedExports: { useAudioState: () => providerAudioState },
});
mock.module("@/lib/audio-controls-context", {
    namedExports: { useAudioControls: () => providerControls },
});
mock.module("@/lib/audio-engine", {
    namedExports: {
        createRuntimeAudioEngine: () => providerPlaybackEngine,
    },
});
mock.module("@/lib/logger", {
    namedExports: {
        frontendLogger: {
            child: () => ({
                error: () => undefined,
                info: () => undefined,
                warn: () => undefined,
            }),
            error: () => undefined,
            info: () => undefined,
            warn: () => undefined,
        },
    },
});

const originalProviderSocketMethods = {
    probeRoute: listenTogetherSocket.probeRoute,
    connect: listenTogetherSocket.connect,
    disconnect: listenTogetherSocket.disconnect,
    joinGroup: listenTogetherSocket.joinGroup,
    reportReady: listenTogetherSocket.reportReady,
    play: listenTogetherSocket.play,
    pause: listenTogetherSocket.pause,
    seek: listenTogetherSocket.seek,
    next: listenTogetherSocket.next,
    previous: listenTogetherSocket.previous,
    setTrack: listenTogetherSocket.setTrack,
    addToQueue: listenTogetherSocket.addToQueue,
    removeFromQueue: listenTogetherSocket.removeFromQueue,
    clearQueue: listenTogetherSocket.clearQueue,
};
const originalProviderSocketConnectedDescriptor =
    Object.getOwnPropertyDescriptor(listenTogetherSocket, "isConnected");
const providerApi = api as unknown as {
    getMyListenGroup: () => Promise<MockGroupSnapshot | null>;
    joinListenGroup: (joinCode: string) => Promise<MockGroupSnapshot>;
};
const originalGetMyListenGroup = providerApi.getMyListenGroup;
const originalJoinListenGroup = providerApi.joinListenGroup;
let providerBoundaryStubsInstalled = false;

function installProviderBoundaryStubs(): void {
    if (providerBoundaryStubsInstalled) return;
    providerBoundaryStubsInstalled = true;
    const socket = listenTogetherSocket as unknown as typeof providerSocket;
    // Delegate dynamically so tests can swap the probe stub mid-test.
    socket.probeRoute = (
        ...args: Parameters<typeof providerSocket.probeRoute>
    ) => providerSocket.probeRoute(...args);
    socket.connect = providerSocket.connect;
    socket.disconnect = providerSocket.disconnect;
    socket.joinGroup = providerSocket.joinGroup;
    socket.reportReady = providerSocket.reportReady;
    socket.play = providerSocket.play;
    socket.pause = providerSocket.pause;
    socket.seek = providerSocket.seek;
    socket.next = providerSocket.next;
    socket.previous = providerSocket.previous;
    socket.setTrack = providerSocket.setTrack;
    socket.addToQueue = providerSocket.addToQueue;
    socket.removeFromQueue = providerSocket.removeFromQueue;
    socket.clearQueue = providerSocket.clearQueue;
    Object.defineProperty(listenTogetherSocket, "isConnected", {
        configurable: true,
        get: () => providerSocket.isConnected,
    });
    providerApi.getMyListenGroup = async () => providerApiState.group;
    providerApi.joinListenGroup = async () => {
        assert.ok(providerApiState.group, "provider group fixture is missing");
        return providerApiState.group;
    };
}

after(() => {
    if (!providerBoundaryStubsInstalled) return;
    const socket = listenTogetherSocket as unknown as typeof providerSocket;
    socket.probeRoute =
        originalProviderSocketMethods.probeRoute.bind(listenTogetherSocket);
    socket.connect =
        originalProviderSocketMethods.connect.bind(listenTogetherSocket);
    socket.disconnect =
        originalProviderSocketMethods.disconnect.bind(listenTogetherSocket);
    socket.joinGroup =
        originalProviderSocketMethods.joinGroup.bind(listenTogetherSocket);
    socket.reportReady =
        originalProviderSocketMethods.reportReady.bind(listenTogetherSocket);
    socket.play = originalProviderSocketMethods.play.bind(listenTogetherSocket);
    socket.pause =
        originalProviderSocketMethods.pause.bind(listenTogetherSocket);
    socket.seek = originalProviderSocketMethods.seek.bind(listenTogetherSocket);
    socket.next = originalProviderSocketMethods.next.bind(listenTogetherSocket);
    socket.previous =
        originalProviderSocketMethods.previous.bind(listenTogetherSocket);
    socket.setTrack =
        originalProviderSocketMethods.setTrack.bind(listenTogetherSocket);
    socket.addToQueue =
        originalProviderSocketMethods.addToQueue.bind(listenTogetherSocket);
    socket.removeFromQueue =
        originalProviderSocketMethods.removeFromQueue.bind(
            listenTogetherSocket,
        );
    socket.clearQueue =
        originalProviderSocketMethods.clearQueue.bind(listenTogetherSocket);
    if (originalProviderSocketConnectedDescriptor) {
        Object.defineProperty(
            listenTogetherSocket,
            "isConnected",
            originalProviderSocketConnectedDescriptor,
        );
    } else {
        delete (listenTogetherSocket as unknown as { isConnected?: boolean })
            .isConnected;
    }
    providerApi.getMyListenGroup = originalGetMyListenGroup;
    providerApi.joinListenGroup = originalJoinListenGroup;
});
mock.module("sonner", {
    namedExports: {
        toast: {
            error: () => undefined,
            info: () => undefined,
            success: () => undefined,
        },
    },
});

function makeTrack(id: string): MockTrack {
    return {
        id,
        title: `Track ${id}`,
        duration: 180,
        artist: { id: "artist-id", name: "Artist" },
        album: { id: "album-id", title: "Album", coverArt: null },
        mediaSource: "youtube",
        streamSource: "youtube",
        youtubeVideoId: `video-${id}`,
    };
}

function makeGroup(isHost: boolean, currentIndex: number): MockGroupSnapshot {
    const queue = [makeTrack("remote-0"), makeTrack("remote-1")];
    return {
        id: "group-provider",
        name: "Provider group",
        joinCode: "ABC123",
        groupType: "host-follower",
        visibility: "private",
        isActive: true,
        hostUserId: "host-id",
        syncState: "playing",
        playback: {
            queue,
            currentIndex,
            isPlaying: true,
            positionMs: 0,
            serverTime: Date.now(),
            stateVersion: 1,
            trackId: queue[currentIndex]?.id ?? null,
        },
        members: [
            {
                userId: "host-id",
                username: "Host",
                isHost: true,
                joinedAt: "2026-01-01T00:00:00.000Z",
                isConnected: true,
            },
            {
                userId: "guest-id",
                username: "Guest",
                isHost: false,
                joinedAt: "2026-01-01T00:00:00.000Z",
                isConnected: true,
            },
        ],
    };
}

function resetProviderHarness(isHost: boolean, currentIndex: number): void {
    const group = makeGroup(isHost, currentIndex);
    providerAuthState.userId = isHost ? "host-id" : "guest-id";
    providerApiState.group = group;
    providerSocket.isConnected = false;
    providerSocket.probeRoute = async () => ({ ok: true });
    providerSocketState.callbacks = null;
    providerSocketState.joinGroupCalls = [];
    providerSocketState.joinGroupImplementation = null;
    providerSocketState.seekCalls = [];
    providerSocketState.seekStateVersions = [];
    providerSocketState.reportReadyCalls = 0;
    providerSocketState.disconnectCalls = 0;
    providerEngineState.currentTime = 0;
    providerEngineState.duration = 180;
    providerEngineState.playing = false;
    providerEngineState.reloadCalls = 0;
    providerEngineState.listeners.clear();
    providerControlCalls.seek = [];
    providerControlCalls.resume = 0;
    providerControlCalls.resumeOptions = [];
    providerControlCalls.pause = 0;
    providerAudioState.queue = group.playback.queue;
    providerAudioState.currentIndex = currentIndex;
    providerAudioState.currentTrack =
        group.playback.queue[currentIndex] ?? null;
    providerAudioState.playbackType = "track";
    providerAudioStateCalls.currentIndex = [];
    providerAudioStateCalls.selectedIndex = [];
    providerAudioStateCalls.currentTrack = [];
}

function getProviderGroup(): MockGroupSnapshot {
    assert.ok(providerApiState.group, "provider group fixture is missing");
    return providerApiState.group;
}

function restoreBrowserGlobals(): void {
    (globalScope as any).window = previousWindow;
    (globalScope as any).localStorage = previousLocalStorage;
}

function emitProviderEngineLoad(): void {
    const listeners = [
        ...(providerEngineState.listeners.get("load") ?? new Set()),
    ];
    for (const listener of listeners) {
        listener();
    }
}

type ListenTogetherApi = ReturnType<
    typeof import("../../lib/listen-together-context").useListenTogether
>;

async function mountListenTogetherProvider(
    isHost: boolean,
    currentIndex: number,
    options?: { connect?: boolean },
) {
    const connect = options?.connect ?? true;
    installProviderBoundaryStubs();
    resetProviderHarness(isHost, currentIndex);
    restoreBrowserGlobals();
    if (!connect) {
        // Mount with a failing route probe: the group is retained but no
        // socket connection is made (recheckSocketRoute makes the first one).
        providerSocket.probeRoute = async () => ({
            ok: false,
            reason: "probe-failed",
            status: 502,
        });
    }
    const { ListenTogetherProvider, useListenTogether } =
        await import("../../lib/listen-together-context");
    const { createRoot } = await import("react-dom/client");
    const latestRef: { current: ListenTogetherApi | null } = { current: null };

    function Probe() {
        latestRef.current = useListenTogether();
        return null;
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => {
        root.render(
            React.createElement(
                ListenTogetherProvider,
                null,
                React.createElement(Probe),
            ),
        );
    });
    if (connect) {
        await React.act(async () => {
            await waitFor(
                () => providerSocketState.callbacks !== null,
                "provider socket callbacks were not registered",
            );
        });
        providerSocket.isConnected = true;
        await React.act(async () => {
            providerSocketState.callbacks?.onConnect();
        });
    }

    return {
        latest: () => {
            assert.ok(
                latestRef.current,
                "listen-together context did not render",
            );
            return latestRef.current;
        },
        callbacks: () => {
            assert.ok(
                providerSocketState.callbacks,
                "socket callbacks missing",
            );
            return providerSocketState.callbacks;
        },
        act: async (action: () => void | Promise<void>) => {
            await React.act(async () => {
                await action();
            });
        },
        unmount: async () => {
            await React.act(async () => root.unmount());
            container.remove();
        },
    };
}

for (const event of ["transport error", "reconnect attempt"] as const) {
    test(`the lobby can verify the route after a group ends during a ${event}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const host = await mountListenTogetherProvider(true, 0);
        t.after(host.unmount);
        await host.act(() => {
            if (event === "transport error")
                host.callbacks().onError(new Error(event));
            else {
                host.callbacks().onReconnectAttempt?.(1);
                t.mock.timers.tick(2000);
            }
        });
        assert.equal(host.latest().socketRouteStatus, "checking");
        await host.act(() =>
            host.callbacks().onGroupEnded({ reason: "ended" }),
        );
        await host.act(() => t.mock.timers.tick(1500));
        assert.equal(host.latest().canUseListenTogether, true);
    });
}

for (const end of ["unmount", "group change"] as const) {
    test(`pending readiness and reconnect work stop on ${end}`, async (t) => {
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const host = await mountListenTogetherProvider(true, 0);
        const pending = Promise.withResolvers<void>();
        const ready = t.mock.method(
            listenTogetherSocket,
            "reportReady",
            async () => {},
        );
        ready.mock.mockImplementationOnce(() => pending.promise);
        await host.act(() => {
            host.callbacks().onWaiting({
                trackId: "remote-0",
                currentIndex: 0,
            });
            emitProviderEngineLoad();
            host.callbacks().onReconnect?.(1);
            host.callbacks().onGroupState(getProviderGroup());
        });
        assert.equal(ready.mock.callCount(), 1);
        assert.equal(providerEngineState.reloadCalls, 1);
        if (end === "unmount") {
            await host.unmount();
            assert.equal(providerEngineState.listeners.get("load")?.size, 0);
        } else {
            t.after(host.unmount);
            providerApiState.group = {
                ...getProviderGroup(),
                id: "replacement",
            };
            await host.act(async () => {
                await host.latest().joinGroup("ABC123");
            });
            assert.equal(host.latest().activeGroup?.id, "replacement");
        }
        const resumes = providerControlCalls.resume;
        pending.reject(new Error("conflict"));
        await host.act(async () => {
            await flushMicrotasks();
            emitProviderEngineLoad();
            t.mock.timers.tick(180);
            t.mock.timers.tick(150);
        });
        assert.equal(ready.mock.callCount(), 1);
        assert.equal(providerControlCalls.resume, resumes);
    });
}

test("a failed route check cannot override a later reconnect", async (t) => {
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    const probe = Promise.withResolvers<{
        ok: false;
        reason: "network-error";
    }>();
    providerSocket.probeRoute = () => probe.promise;
    await host.act(async () => {
        const result = host.latest().recheckSocketRoute();
        host.callbacks().onReconnect?.(1);
        probe.resolve({ ok: false, reason: "network-error" });
        await result;
    });
    assert.equal(host.latest().socketRouteStatus, "ok");
    assert.equal(host.latest().socketRouteError, null);
});

test("a route recheck cannot reopen the socket after unmount", async () => {
    const host = await mountListenTogetherProvider(true, 0, { connect: false });
    const probe = Promise.withResolvers<{ ok: true }>();
    providerSocket.probeRoute = () => probe.promise;
    let result!: Promise<boolean>;
    await host.act(() => {
        result = host.latest().recheckSocketRoute();
    });
    await host.unmount();
    probe.resolve({ ok: true });
    await result;
    assert.deepEqual(providerSocketState.joinGroupCalls, []);
});

for (const action of ["createGroup", "joinGroup"] as const) {
    test(`${action} cannot adopt a group or clear a new listener's pending state after unmount`, async (t) => {
        const host = await mountListenTogetherProvider(true, 0);
        const response = Promise.withResolvers<MockGroupSnapshot>();
        const request = t.mock.method(
            api,
            action === "createGroup" ? "createListenGroup" : "joinListenGroup",
            () => response.promise,
        );
        let result!: ReturnType<ListenTogetherApi["joinGroup"]>;
        await host.act(async () => {
            result =
                action === "createGroup"
                    ? host.latest().createGroup({ useCurrentQueue: false })
                    : host.latest().joinGroup("ABC123");
            await flushMicrotasks();
        });
        assert.equal(request.mock.callCount(), 1);
        await host.unmount();
        setListenTogetherMembershipPending(true);
        response.resolve(makeGroup(true, 0));
        const group = await result;
        assert.deepEqual(providerSocketState.joinGroupCalls, [
            "group-provider",
        ]);
        assert.equal(group, null);
        assert.equal(isListenTogetherMembershipPending(), true);
    });
}

test("unmounting the player retires the old group socket and session", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const host = await mountListenTogetherProvider(true, 0);
    assert.equal(getListenTogetherSessionSnapshot()?.groupId, "group-provider");
    const probe = t.mock.method(providerSocket, "probeRoute");
    await host.act(() =>
        host.callbacks().onError(new Error("transport error")),
    );
    await host.unmount();
    t.mock.timers.tick(1500);
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(providerSocket.isConnected, false);
    assert.equal(getListenTogetherSessionSnapshot(), null);
});

test("membership revocation fully clears the active client session", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(async () => {
        await waitFor(
            () =>
                getListenTogetherSessionSnapshot()?.groupId ===
                "group-provider",
            "provider session snapshot was not persisted",
        );
    });
    const onMembershipRevoked = guest.callbacks().onMembershipRevoked;
    assert.ok(onMembershipRevoked);

    await guest.act(() => {
        onMembershipRevoked({ groupId: "group-provider" });
    });

    assert.equal(guest.latest().activeGroup, null);
    assert.equal(guest.latest().isInGroup, false);
    assert.equal(guest.latest().isConnected, false);
    assert.equal(guest.latest().hasConnectedOnce, false);
    assert.equal(getListenTogetherSessionSnapshot(), null);
    assert.equal(providerSocketState.disconnectCalls, 1);
});

test("self member-left falls back to cleanup while another departure does not", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);

    await guest.act(() =>
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
        }),
    );
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.equal(providerSocketState.disconnectCalls, 0);

    await guest.act(() =>
        guest.callbacks().onMemberLeft({
            userId: "guest-id",
            username: "Guest",
        }),
    );

    assert.equal(guest.latest().activeGroup, null);
    assert.equal(getListenTogetherSessionSnapshot(), null);
    assert.equal(providerSocketState.disconnectCalls, 1);
});

test("member events from a previous group on the same socket are discarded", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);

    // A stale self-departure from an earlier group must not tear down the
    // current session (the socket is reused across group switches).
    await guest.act(() =>
        guest.callbacks().onMemberLeft({
            userId: "guest-id",
            username: "Guest",
            groupId: "group-previous",
        }),
    );
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.equal(providerSocketState.disconnectCalls, 0);

    // A stale join from another group must not toast or mutate members.
    await guest.act(() =>
        guest.callbacks().onMemberJoined({
            userId: "stranger",
            username: "Stranger",
            groupId: "group-previous",
        }),
    );
    assert.equal(
        guest
            .latest()
            .activeGroup?.members.some((m) => m.userId === "stranger"),
        false,
    );

    // A matching groupId still performs the self-departure cleanup.
    await guest.act(() =>
        guest.callbacks().onMemberLeft({
            userId: "guest-id",
            username: "Guest",
            groupId: "group-provider",
        }),
    );
    assert.equal(guest.latest().activeGroup, null);
    assert.equal(providerSocketState.disconnectCalls, 1);
});

test("versionless membership events apply before versioned authority is observed", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);

    await guest.act(() =>
        guest.callbacks().onMemberJoined({
            userId: "returning-id",
            username: "Returning",
            groupId: "group-provider",
        }),
    );

    assert.equal(
        guest
            .latest()
            .activeGroup?.members.some(
                (member) => member.userId === "returning-id",
            ),
        true,
    );
    assert.deepEqual(providerSocketState.joinGroupCalls, ["group-provider"]);
});

test("versionless membership events resync after versioned authority is observed", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);

    await guest.act(() =>
        guest.callbacks().onMemberJoined({
            userId: "returning-id",
            username: "Returning",
            groupId: "group-provider",
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];

    await guest.act(() =>
        guest.callbacks().onMemberLeft({
            userId: "returning-id",
            username: "Returning",
            groupId: "group-provider",
            membershipVersion: 10,
        }),
    );
    assert.equal(
        guest
            .latest()
            .activeGroup?.members.some(
                (member) => member.userId === "returning-id",
            ),
        true,
    );

    let staleRevocationAccepted: boolean | void = true;
    await guest.act(() => {
        staleRevocationAccepted = guest.callbacks().onMembershipRevoked?.({
            groupId: "group-provider",
            membershipVersion: 10,
        });
    });
    assert.equal(staleRevocationAccepted, false);
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.deepEqual(providerSocketState.joinGroupCalls, []);

    await guest.act(async () => {
        guest.callbacks().onMemberLeft({
            userId: "returning-id",
            username: "Returning",
            groupId: "group-provider",
        });
        await flushMicrotasks();
    });
    assert.equal(
        guest
            .latest()
            .activeGroup?.members.some(
                (member) => member.userId === "returning-id",
            ),
        true,
    );
    assert.deepEqual(providerSocketState.joinGroupCalls, ["group-provider"]);
});

test("terminal versionless self-departure resync clears the session", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() =>
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];
    providerSocketState.joinGroupImplementation = async () => {
        throw Object.assign(new Error("Not a member of this group"), {
            code: "NOT_MEMBER",
        });
    };

    await guest.act(async () => {
        guest.callbacks().onMemberLeft({
            userId: "guest-id",
            username: "Guest",
            groupId: "group-provider",
        });
        await flushMicrotasks();
    });

    assert.deepEqual(providerSocketState.joinGroupCalls, ["group-provider"]);
    assert.equal(guest.latest().activeGroup, null);
    assert.equal(guest.latest().isInGroup, false);
    assert.equal(getListenTogetherSessionSnapshot(), null);
    assert.equal(providerSocketState.disconnectCalls, 1);
});

test("delayed terminal resync from an earlier membership does not clear a rejoin", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() =>
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];
    let rejectEarlierResync: ((error: Error) => void) | null = null;
    providerSocketState.joinGroupImplementation = () =>
        new Promise<void>((_resolve, reject) => {
            rejectEarlierResync = reject;
        });

    await guest.act(() => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
    });
    assert.ok(rejectEarlierResync);

    await guest.act(() => guest.callbacks().onGroupEnded({ reason: "ended" }));
    providerSocketState.joinGroupImplementation = null;
    await guest.act(async () => {
        await guest.latest().joinGroup("ABC123");
    });

    await guest.act(async () => {
        rejectEarlierResync?.(
            Object.assign(new Error("Not a member of this group"), {
                code: "NOT_MEMBER",
            }),
        );
        await flushMicrotasks();
    });

    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.equal(guest.latest().isInGroup, true);
    assert.equal(getListenTogetherSessionSnapshot()?.groupId, "group-provider");
});

test("resync single-flight ownership is isolated across membership generations", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() =>
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];
    const pendingResyncs: Array<{
        resolve: () => void;
        reject: (error: Error) => void;
    }> = [];
    providerSocketState.joinGroupImplementation = () =>
        new Promise<void>((resolve, reject) => {
            pendingResyncs.push({ resolve, reject });
        });

    await guest.act(() => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
    });
    assert.equal(pendingResyncs.length, 1);

    await guest.act(() => guest.callbacks().onGroupEnded({ reason: "ended" }));
    providerSocketState.joinGroupImplementation = null;
    await guest.act(async () => {
        await guest.latest().joinGroup("ABC123");
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 12,
        });
    });
    providerSocketState.joinGroupImplementation = () =>
        new Promise<void>((resolve, reject) => {
            pendingResyncs.push({ resolve, reject });
        });

    await guest.act(() => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
    });
    assert.equal(pendingResyncs.length, 2);

    await guest.act(async () => {
        pendingResyncs[0]?.resolve();
        await flushMicrotasks();
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
    });
    assert.equal(pendingResyncs.length, 2);

    await guest.act(async () => {
        pendingResyncs[1]?.resolve();
        await flushMicrotasks();
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
    });
    assert.equal(pendingResyncs.length, 3);
    pendingResyncs[2]?.resolve();
});

test("transient versionless membership resync failures retain the session and allow retry", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() =>
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];
    providerSocketState.joinGroupImplementation = async () => {
        throw Object.assign(new Error("lock conflict"), {
            code: "CONFLICT",
            transient: true,
            retryable: true,
        });
    };

    await guest.act(async () => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
        await flushMicrotasks();
    });
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.equal(getListenTogetherSessionSnapshot()?.groupId, "group-provider");

    await guest.act(async () => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
        await flushMicrotasks();
    });

    assert.deepEqual(providerSocketState.joinGroupCalls, [
        "group-provider",
        "group-provider",
    ]);
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
    assert.equal(providerSocketState.disconnectCalls, 0);
});

test("concurrent versionless membership resync triggers share one request", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() =>
        guest.callbacks().onGroupState({
            ...getProviderGroup(),
            membershipVersion: 11,
        }),
    );
    providerSocketState.joinGroupCalls = [];
    let resolveResync: (() => void) | null = null;
    providerSocketState.joinGroupImplementation = () =>
        new Promise<void>((resolve) => {
            resolveResync = resolve;
        });

    await guest.act(() => {
        guest.callbacks().onMemberLeft({
            userId: "host-id",
            username: "Host",
            groupId: "group-provider",
        });
        guest.callbacks().onMembershipRevoked?.({
            groupId: "group-provider",
        });
    });

    assert.deepEqual(providerSocketState.joinGroupCalls, ["group-provider"]);
    assert.ok(resolveResync);
    await guest.act(async () => {
        resolveResync?.();
        await flushMicrotasks();
    });
    assert.equal(guest.latest().activeGroup?.id, "group-provider");
});

test("an older membership snapshot keeps playback fields without regressing members", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    const current = {
        ...makeGroup(false, 0),
        membershipVersion: 11,
        playback: {
            ...makeGroup(false, 0).playback,
            stateVersion: 2,
        },
        members: [
            ...makeGroup(false, 0).members,
            {
                userId: "returning-id",
                username: "Returning",
                isHost: false,
                joinedAt: "2026-01-02T00:00:00.000Z",
                isConnected: true,
            },
        ],
    };
    await guest.act(() => guest.callbacks().onGroupState(current));
    const delayed = {
        ...makeGroup(false, 1),
        membershipVersion: 10,
        playback: {
            ...makeGroup(false, 1).playback,
            stateVersion: 3,
        },
    };

    await guest.act(() => guest.callbacks().onGroupState(delayed));

    assert.equal(guest.latest().activeGroup?.playback.currentIndex, 1);
    assert.equal(
        guest
            .latest()
            .activeGroup?.members.some(
                (member) => member.userId === "returning-id",
            ),
        true,
    );
    assert.equal(guest.latest().activeGroup?.membershipVersion, 11);
});

test("ready-gated play-at resumes hosts without seeking and followers with a compensated seek", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const host = await mountListenTogetherProvider(true, 0);
    await host.act(() => host.callbacks().onGroupState(getProviderGroup()));
    await host.act(() => host.latest().syncSetTrack(1));
    const waitingHostSnapshot = {
        ...makeGroup(true, 1),
        syncState: "waiting" as const,
        playback: {
            ...makeGroup(true, 1).playback,
            isPlaying: false,
            stateVersion: 2,
        },
    };
    await host.act(() => host.callbacks().onGroupState(waitingHostSnapshot));
    assert.equal(providerEngineState.playing, false);

    providerControlCalls.seek = [];
    providerControlCalls.resume = 0;
    providerControlCalls.resumeOptions = [];

    await host.act(() =>
        host.callbacks().onPlayAt({
            positionMs: 0,
            serverTime: 98_000,
            stateVersion: 3,
        }),
    );

    assert.deepEqual(providerControlCalls.seek, []);
    assert.equal(providerControlCalls.resume, 1);
    assert.deepEqual(providerControlCalls.resumeOptions, [
        { suppressListenTogetherBroadcast: true },
    ]);
    assert.equal(providerEngineState.playing, true);
    await host.unmount();

    const guest = await mountListenTogetherProvider(false, 1);
    await guest.act(() => guest.callbacks().onGroupState(getProviderGroup()));
    const waitingGuestSnapshot = {
        ...makeGroup(false, 1),
        syncState: "waiting" as const,
        playback: {
            ...makeGroup(false, 1).playback,
            isPlaying: false,
            stateVersion: 2,
        },
    };
    await guest.act(() => guest.callbacks().onGroupState(waitingGuestSnapshot));
    assert.equal(providerEngineState.playing, false);
    providerControlCalls.seek = [];
    providerControlCalls.resume = 0;

    await guest.act(() =>
        guest.callbacks().onPlayAt({
            positionMs: 0,
            serverTime: 98_000,
            stateVersion: 3,
        }),
    );

    assert.deepEqual(providerControlCalls.seek, [2]);
    assert.equal(providerControlCalls.resume, 1);
    assert.equal(providerEngineState.currentTime, 2);
    await guest.unmount();
});

test("play-at leaves an already-playing optimistic host selection alone", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    await host.act(() => host.callbacks().onGroupState(getProviderGroup()));
    await host.act(() => host.latest().syncSetTrack(1));
    providerControlCalls.seek = [];
    providerControlCalls.resume = 0;

    await host.act(() =>
        host.callbacks().onPlayAt({
            positionMs: 0,
            serverTime: 98_000,
            stateVersion: 2,
        }),
    );

    assert.deepEqual(providerControlCalls.seek, []);
    assert.equal(providerControlCalls.resume, 0);
    assert.equal(providerEngineState.playing, true);
});

test("initial host hydration adopts group position once before ignoring delta echoes", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    const hydrated = {
        ...makeGroup(true, 0),
        playback: {
            ...makeGroup(true, 0).playback,
            positionMs: 20_000,
            serverTime: 95_000,
        },
    };

    await host.act(() => host.callbacks().onGroupState(hydrated));

    assert.deepEqual(providerControlCalls.seek, [25]);
    providerEngineState.currentTime = 33;
    await host.act(() =>
        host.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 50_000,
            serverTime: 100_000,
            stateVersion: 2,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );

    assert.deepEqual(providerControlCalls.seek, [25]);
    assert.equal(providerEngineState.currentTime, 33);
});

test("host hydration seeks even when the target sits inside the drift threshold", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    const nearZero = {
        ...makeGroup(true, 0),
        playback: {
            ...makeGroup(true, 0).playback,
            positionMs: 1_200,
            serverTime: 100_000,
        },
    };

    await host.act(() => host.callbacks().onGroupState(nearZero));

    // Engine sits at 0 and the 1.2s target is inside the 1.5s follower
    // threshold; an adopting host must still take the group position or its
    // zeroed local timeline becomes authoritative on the next heartbeat.
    assert.deepEqual(providerControlCalls.seek, [1.2]);
});

test("re-check after a failed mount probe still hydrates the host position", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const host = await mountListenTogetherProvider(true, 0, { connect: false });
    t.after(host.unmount);
    assert.equal(providerSocketState.callbacks, null);

    providerSocket.probeRoute = async () => ({ ok: true });
    await host.act(async () => {
        assert.equal(await host.latest().recheckSocketRoute(), true);
    });
    providerSocket.isConnected = true;
    await host.act(() => host.callbacks().onConnect());
    const hydrated = {
        ...makeGroup(true, 0),
        playback: {
            ...makeGroup(true, 0).playback,
            positionMs: 20_000,
            serverTime: 95_000,
        },
    };
    await host.act(() => host.callbacks().onGroupState(hydrated));

    // This re-check made the session's FIRST connection: the restored host
    // must adopt the compensated group position, not stay at 0.
    assert.deepEqual(providerControlCalls.seek, [25]);
});

test("live-session re-check reconnect never adopts the server position onto the host", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    // Start with a session that has NEVER connected, so a stale pre-await
    // adoption decision would read "adopt". The first connection then happens
    // DURING the deferred probe; the post-probe connectSocket must see it.
    const host = await mountListenTogetherProvider(true, 0, { connect: false });
    t.after(host.unmount);

    let releaseProbe: (() => void) | null = null;
    providerSocket.probeRoute = async () => {
        await new Promise<void>((resolve) => {
            releaseProbe = resolve;
        });
        return { ok: true };
    };
    await host.act(async () => {
        const pending = host.latest().recheckSocketRoute();
        await waitFor(() => releaseProbe !== null, "probe never started");

        // While the probe is pending: a racing path completes the session's
        // first connection lifecycle, then the socket drops again.
        providerSocket.probeRoute = async () => ({ ok: true });
        assert.equal(await host.latest().recheckSocketRoute(), true);
        providerSocket.isConnected = true;
        host.callbacks().onConnect();
        providerSocket.isConnected = false;

        providerEngineState.currentTime = 42;
        providerEngineState.playing = true;
        providerControlCalls.seek = [];

        releaseProbe?.();
        assert.equal(await pending, true);
    });
    const staleSnapshot = {
        ...makeGroup(true, 0),
        playback: {
            ...makeGroup(true, 0).playback,
            positionMs: 20_000,
            serverTime: 95_000,
            stateVersion: 5,
        },
    };
    await host.act(() => host.callbacks().onGroupState(staleSnapshot));

    // The deferred re-check's connectSocket ran AFTER the first connection:
    // it must read the ref at call time and not re-arm adoption, keeping the
    // host's live local timeline authoritative over the stale snapshot.
    assert.deepEqual(providerControlCalls.seek, []);
    assert.equal(providerEngineState.currentTime, 42);
});

test("reconnect recovery restores host position and compensates follower position", async (t) => {
    t.mock.method(Date, "now", () => 100_000);
    const reconnectSnapshot = {
        ...makeGroup(true, 0),
        playback: {
            ...makeGroup(true, 0).playback,
            positionMs: 20_000,
            serverTime: 95_000,
            stateVersion: 2,
        },
    };
    const host = await mountListenTogetherProvider(true, 0);
    await host.act(() => host.callbacks().onGroupState(getProviderGroup()));
    providerControlCalls.seek = [];
    providerControlCalls.resume = 0;
    providerControlCalls.resumeOptions = [];
    providerEngineState.currentTime = 42;
    providerEngineState.playing = true;

    await host.act(() => {
        host.callbacks().onReconnect?.(1);
        host.callbacks().onConnect();
        host.callbacks().onGroupState(reconnectSnapshot);
    });

    assert.equal(providerEngineState.reloadCalls, 1);
    assert.equal(providerEngineState.currentTime, 42);
    await host.act(() => emitProviderEngineLoad());
    assert.deepEqual(providerControlCalls.seek, [42]);
    assert.deepEqual(providerControlCalls.resumeOptions, [
        { suppressListenTogetherBroadcast: true },
    ]);
    await host.unmount();

    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    await guest.act(() => guest.callbacks().onGroupState(getProviderGroup()));
    providerEngineState.currentTime = 42;
    providerEngineState.playing = true;
    await guest.act(() => {
        guest.callbacks().onReconnect?.(1);
        guest.callbacks().onConnect();
        guest.callbacks().onGroupState(reconnectSnapshot);
    });
    const seeksBeforeReload = providerControlCalls.seek.length;

    assert.equal(providerEngineState.reloadCalls, 1);
    await guest.act(() => emitProviderEngineLoad());
    assert.equal(providerControlCalls.seek.length, seeksBeforeReload + 1);
    assert.equal(providerControlCalls.seek.at(-1), 25);
    assert.equal(providerEngineState.currentTime, 25);
});

test("rejoin exhaustion requests one bounded group resync", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    providerSocketState.joinGroupCalls = [];

    await guest.act(async () => {
        guest.callbacks().onRejoinFailed?.(new Error("rejoin exhausted"));
        await flushMicrotasks();
    });

    assert.deepEqual(providerSocketState.joinGroupCalls, ["group-provider"]);
});

test("host playback-delta echoes preserve local position while followers seek", async (t) => {
    const host = await mountListenTogetherProvider(true, 0);
    providerEngineState.playing = true;
    providerEngineState.currentTime = 10;
    providerControlCalls.seek = [];

    await host.act(() =>
        host.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 15_000,
            serverTime: Date.now() + 1_000,
            stateVersion: 2,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );

    assert.deepEqual(providerControlCalls.seek, []);
    assert.equal(providerEngineState.currentTime, 10);
    await host.unmount();

    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    providerEngineState.playing = true;
    providerEngineState.currentTime = 10;
    providerControlCalls.seek = [];

    await guest.act(() =>
        guest.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 15_000,
            serverTime: Date.now() + 1_000,
            stateVersion: 2,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );

    assert.deepEqual(providerControlCalls.seek, [15]);
    assert.equal(providerEngineState.currentTime, 15);
});

test("tripped followers suppress heartbeat restarts until a track-changing delta arrives", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    providerEngineState.playing = false;
    providerEngineState.currentTime = 5;
    providerControlCalls.resume = 0;
    setPlaybackAutoRestartSuppressed(true);

    await guest.act(() =>
        guest.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 5_000,
            serverTime: Date.now(),
            stateVersion: 2,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );
    await guest.act(() =>
        guest.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 10_000,
            serverTime: Date.now(),
            stateVersion: 3,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );

    assert.equal(providerControlCalls.resume, 0);
    assert.equal(isPlaybackAutoRestartSuppressed(), true);

    await guest.act(() =>
        guest.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 0,
            serverTime: Date.now(),
            stateVersion: 4,
            currentIndex: 1,
            trackId: "remote-1",
        }),
    );

    assert.equal(providerAudioState.currentTrack?.id, "remote-1");
    assert.equal(providerControlCalls.resume, 1);
    assert.equal(isPlaybackAutoRestartSuppressed(), false);
    assert.deepEqual(consumePlaybackAdvanceOrigin(), {
        origin: "manual",
        originatingTrackId: "remote-0",
    });
});

test("follower error-resync track changes consume their marker without a reset", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    writePlaybackAdvanceOrigin("error", "remote-0");

    await guest.act(() =>
        guest.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 0,
            serverTime: Date.now(),
            stateVersion: 2,
            currentIndex: 1,
            trackId: "remote-1",
        }),
    );

    assert.equal(providerAudioState.currentTrack?.id, "remote-1");
    assert.equal(providerControlCalls.resume, 1);
    assert.equal(consumePlaybackAdvanceOrigin(), null);
});

test("remote-apply guards clear without animation frames so host heartbeats continue", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = () =>
        0 as unknown as ReturnType<typeof requestAnimationFrame>;
    t.after(() => {
        globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    });
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    providerEngineState.playing = true;
    providerEngineState.currentTime = 12.5;

    await host.act(() =>
        host.callbacks().onPlaybackDelta({
            isPlaying: true,
            positionMs: 12_500,
            serverTime: Date.now(),
            stateVersion: 2,
            currentIndex: 0,
            trackId: "remote-0",
        }),
    );
    t.mock.timers.tick(5_000);

    assert.deepEqual(providerSocketState.seekCalls, [12_500]);
    assert.deepEqual(providerSocketState.seekStateVersions, [2]);
});

test("availability remaps update queue identity idempotently and preserve swap position", async (t) => {
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);
    providerAudioState.currentTrack = {
        ...makeTrack("local-0"),
        mediaSource: "local",
        streamSource: undefined,
    };
    providerAudioStateCalls.currentIndex = [];
    providerAudioStateCalls.currentTrack = [];
    const onAvailability = host.callbacks().onAvailability;
    assert.ok(onAvailability);

    await host.act(() =>
        onAvailability({
            availability: [
                {
                    queueIndex: 0,
                    available: true,
                    source: "local",
                    localTrackId: "local-0",
                },
            ],
            stateVersion: 1,
        }),
    );

    assert.equal(providerAudioState.queue[0]?.id, "local-0");
    assert.deepEqual(providerAudioStateCalls.currentIndex, []);
    assert.deepEqual(providerAudioStateCalls.currentTrack, []);

    providerEngineState.currentTime = 37.25;
    providerControlCalls.seek = [];
    await host.act(() =>
        onAvailability({
            availability: [
                {
                    queueIndex: 0,
                    available: true,
                    source: "local",
                    localTrackId: "local-1",
                },
            ],
            stateVersion: 1,
        }),
    );

    assert.equal(providerAudioState.currentTrack?.id, "local-1");
    assert.deepEqual(providerControlCalls.seek, []);
    await host.act(() => emitProviderEngineLoad());
    assert.deepEqual(providerControlCalls.seek, [37.25]);
});

test("engine load reports ready without waiting for the polling timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const host = await mountListenTogetherProvider(true, 0);
    t.after(host.unmount);

    await host.act(() =>
        host.callbacks().onWaiting({
            trackId: "remote-0",
            currentIndex: 0,
        }),
    );
    assert.equal(providerSocketState.reportReadyCalls, 0);

    await host.act(() => emitProviderEngineLoad());

    assert.equal(providerSocketState.reportReadyCalls, 1);
});

test("a follower replays the same song only when a snapshot moves within the same queue", async (t) => {
    const guest = await mountListenTogetherProvider(false, 0);
    t.after(guest.unmount);
    let stateVersion = 1;
    const receive = (ids: string[], currentIndex: number) => {
        stateVersion += 1;
        const group = makeGroup(false, 0);
        const playback = {
            ...group.playback,
            queue: ids.map(makeTrack),
            currentIndex,
            stateVersion,
            trackId: ids[currentIndex],
        };
        return guest.act(() =>
            guest.callbacks().onGroupState({ ...group, playback }),
        );
    };
    await receive(["same", "same"], 0);
    providerAudioStateCalls.selectedIndex = [];

    await receive(["same", "same"], 0);
    assert.deepEqual(providerAudioStateCalls.selectedIndex, []);

    await receive(["same", "same"], 1);
    assert.deepEqual(providerAudioStateCalls.selectedIndex, [1]);

    await receive(["same"], 0);
    assert.equal(providerAudioState.currentIndex, 0);
    assert.deepEqual(providerAudioStateCalls.selectedIndex, [1]);
});

for (const isHost of [false, true]) {
    test(`a ${isHost ? "host" : "follower"} keeps the occurrence when the group rewinds the same entry`, async (t) => {
        const member = await mountListenTogetherProvider(isHost, 1);
        t.after(member.unmount);
        providerAudioStateCalls.selectedIndex = [];
        const receive = (currentIndex: number, stateVersion: number) =>
            member.act(() =>
                member.callbacks().onPlaybackDelta({
                    isPlaying: true,
                    positionMs: 0,
                    serverTime: Date.now(),
                    stateVersion,
                    currentIndex,
                    trackId: `remote-${currentIndex}`,
                }),
            );

        await receive(1, 2);
        assert.deepEqual(providerAudioStateCalls.selectedIndex, []);
        await receive(0, 3);
        assert.deepEqual(providerAudioStateCalls.selectedIndex, [0]);
    });
}
