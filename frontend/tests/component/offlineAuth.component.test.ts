import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { DeviceAccess } from "../../lib/deviceLibrary/access";
import {
    makeFile,
    makeProfile,
    MemoryDeviceStorage,
} from "../fixtures/deviceLibrary";

GlobalRegistrator.register({ url: "http://localhost/on-this-device" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const DAY = 24 * 60 * 60 * 1000;
const alice = { id: "alice", username: "alice", role: "user" };
const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });
const rejection = () =>
    Object.assign(httpError(401), { data: { code: "AUTH_REQUIRED" } });
/** The API client ends the session when the server rejects it. */
const rejectSession = () => {
    api.clearToken();
    window.dispatchEvent(
        new CustomEvent("auth:session-expired", {
            detail: { isRejected: true },
        }),
    );
    return rejection();
};
const offline = () => new TypeError("Failed to fetch");

let pathname = "/library";
let now = 100 * DAY;
/** Follows mocked timers in the tests that use them. */
let readClock = () => now;
let openLibrary: () => Promise<void> = async () => {};
let storage = new MemoryDeviceStorage();
let removal: () => Promise<void> = async () => {};
const marker = {
    read: () => localStorage.getItem("soundspan_device_account"),
    write: (scope: string) =>
        localStorage.setItem("soundspan_device_account", scope),
    clear: () => localStorage.removeItem("soundspan_device_account"),
};
const SCOPE = JSON.stringify(["http://localhost", "", "alice"]);
const events: string[] = [];
const push = mock.fn();
let access: DeviceAccess;
mock.module("next/navigation", {
    namedExports: {
        usePathname: () => pathname,
        useRouter: () => ({ push }),
    },
});
mock.module("@/lib/deviceLibrary/runtime", {
    namedExports: {
        getUnsupportedReason: () => null,
        openDeviceLibrary: async (scope: string) => {
            events.push(`open ${scope === SCOPE}`);
            await openLibrary();
        },
        closeDeviceLibrary: () => events.push("close"),
        deviceLibrary: { getState: () => ({ scope: null }) },
        deviceAccess: {
            accept: () => access.accept(),
            subscribe: (listener: () => void) => access.subscribe(listener),
            getCheckedAt: () => access.getCheckedAt(),
            remainingMs: () => access.remainingMs(),
            expire: () => access.expire(),
            unlock: (open: (scope: string) => Promise<void>) =>
                access.unlock(open),
            reject: () => access.reject(),
            signOut: async (remove: boolean) => {
                events.push(`remove ${remove}`);
                await removal();
            },
        },
    },
});

type Api = typeof import("../../lib/api").api;
type Auth = ReturnType<typeof import("../../lib/auth-context").useAuth>;
let api: Api;
let auth: Auth;
let root: Root;
let check: () => Promise<unknown>;

beforeEach(async () => {
    ({ api } = await import("../../lib/api"));
    pathname = "/library";
    now = 100 * DAY;
    readClock = () => now;
    openLibrary = async () => {};
    removal = async () => {};
    storage = new MemoryDeviceStorage().seed({
        files: [makeFile({ scope: SCOPE })],
    });
    await storage.writeProfile(
        makeProfile({ scope: SCOPE, user: alice, checkedAt: now }),
    );
    events.length = 0;
    push.mock.resetCalls();
    api.setToken("access", "pair");
    marker.write(SCOPE);
    access = new DeviceAccess({
        storage,
        marker,
        now: () => readClock(),
        createId: () => "profile",
        hasSession: () => Boolean(api.getToken()),
        readServer: () => api.getServerIdentity(),
    });
    access.capture();
    mock.method(api, "getCurrentUser", () => check());
});

afterEach(async () => {
    await act(async () => root.unmount());
    const { setOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    setOfflineLibrary(false);
    mock.restoreAll();
});

async function launch(): Promise<void> {
    const { createRoot } = await import("react-dom/client");
    const { AuthProvider, useAuth } = await import("../../lib/auth-context");
    function View() {
        auth = useAuth();
        return null;
    }
    root = createRoot(document.createElement("div"));
    await act(async () => {
        root.render(
            React.createElement(AuthProvider, null, React.createElement(View)),
        );
    });
}

const mode = () => ({
    isAuthenticated: auth.isAuthenticated,
    isOfflineLibrary: auth.isOfflineLibrary,
    isOfflineLocked: auth.isOfflineLocked,
    user: auth.user?.id ?? null,
});
const LOCKED_OUT = {
    isAuthenticated: false,
    isOfflineLibrary: false,
    isOfflineLocked: false,
    user: null,
};
const OFFLINE = { ...LOCKED_OUT, isOfflineLibrary: true, user: "alice" };
const ONLINE = { ...LOCKED_OUT, isAuthenticated: true, user: "alice" };

for (const [name, error] of [
    ["an unreachable server", offline()],
    ["a gateway error", httpError(502)],
    [
        "a token that cannot be renewed yet",
        Object.assign(rejection(), { isRefreshUnavailable: true }),
    ],
    ["a proxy that asks for its own sign-in", httpError(401)],
] as const) {
    test(`${name} opens saved music and nothing else`, async () => {
        check = async () => {
            throw error;
        };
        const send = mock.method(globalThis, "fetch", async () =>
            Response.json({}),
        );
        await launch();
        assert.deepEqual(mode(), OFFLINE);
        assert.deepEqual(events, ["open true"]);
        assert.equal(push.mock.callCount(), 0);
        await assert.rejects(api.get("/playback-state"), TypeError);
        assert.equal(send.mock.callCount(), 0);
    });
}

test("a rejected session locks saved music even when it exists", async () => {
    check = async () => {
        await Promise.resolve();
        throw rejectSession();
    };
    mock.method(api, "request", async () => ({ hasAccount: true }));
    await launch();
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.deepEqual(events, ["close"]);
    assert.equal(storage.profiles.get(SCOPE)?.rejectedAt, now);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

for (const isRejected of [true, false]) {
    test(`a session that ended before the app started counts as rejected: ${isRejected}`, async () => {
        api.clearToken();
        mock.method(api, "getSessionExpiry", () => ({ isRejected }));
        mock.method(api, "request", async () => ({ hasAccount: true }));
        check = async () => {
            throw rejection();
        };
        await launch();
        assert.deepEqual(mode(), LOCKED_OUT);
        const { rejectedAt } = storage.profiles.get(SCOPE)!;
        assert.equal(rejectedAt, isRejected ? now : null);
    });
}

test("a session without offline access goes to sign-in", async () => {
    storage.files.clear();
    check = async () => {
        throw offline();
    };
    mock.method(api, "request", check);
    await launch();
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("the offline page stays locked instead of redirecting in a loop", async () => {
    storage.files.clear();
    pathname = "/on-this-device";
    check = async () => {
        throw offline();
    };
    await launch();
    assert.deepEqual(mode(), { ...LOCKED_OUT, isOfflineLocked: true });
    assert.equal(push.mock.callCount(), 0);
});

test("a server that hangs does not keep saved music locked", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const answer = Promise.withResolvers<unknown>();
    check = () => answer.promise;
    await launch();
    assert.equal(auth.isLoading, true);
    await act(async () => t.mock.timers.tick(5_000));
    assert.deepEqual(mode(), OFFLINE);
    await act(async () => answer.resolve(alice));
    assert.deepEqual(mode(), ONLINE);
});

test("a rejection during a slow unlock keeps the music locked", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const answer = Promise.withResolvers<unknown>();
    const opening = Promise.withResolvers<void>();
    check = () => answer.promise;
    openLibrary = () => opening.promise;
    mock.method(api, "request", async () => ({ hasAccount: true }));
    await launch();
    await act(async () => t.mock.timers.tick(5_000));
    assert.deepEqual(events, ["open true"]);
    await act(async () => answer.reject(rejectSession()));
    await act(async () => opening.resolve());
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.equal(storage.profiles.get(SCOPE)?.rejectedAt, now);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

for (const isRejected of [true, false]) {
    test(`an expired session starts the deletion time only when rejected: ${isRejected}`, async () => {
        check = async () => alice;
        await launch();
        await act(async () => {
            await access.confirm(
                { ...api.getServerIdentity(), userId: "alice" },
                alice,
            );
        });
        await act(async () =>
            window.dispatchEvent(
                new CustomEvent("auth:session-expired", {
                    detail: { isRejected },
                }),
            ),
        );
        assert.deepEqual(mode(), LOCKED_OUT);
        assert.equal(events.includes("close"), true);
        const { rejectedAt } = storage.profiles.get(SCOPE)!;
        assert.equal(rejectedAt, isRejected ? now : null);
    });
}

test("reconnecting restores the session of the same account", async () => {
    check = async () => {
        throw offline();
    };
    await launch();
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.deepEqual(mode(), OFFLINE);
    const { isOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    const { getQueryClient } = await import("../../lib/query-client");
    // A refetch that starts too early fails like the offline one.
    const refetch = mock.method(
        getQueryClient(),
        "invalidateQueries",
        async () => assert.equal(isOfflineLibrary(), false),
    );
    check = async () => alice;
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.deepEqual(mode(), ONLINE);
    assert.equal(refetch.mock.callCount(), 1);
});

test("a rejection on reconnect locks saved music", async () => {
    check = async () => {
        throw offline();
    };
    await launch();
    check = async () => {
        throw rejectSession();
    };
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.deepEqual(events.slice(1), ["close"]);
    assert.equal(storage.profiles.get(SCOPE)?.rejectedAt, now);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("offline access ends while the app stays open", async (t) => {
    now += 30 * DAY - 60_000;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    readClock = Date.now;
    check = async () => {
        throw offline();
    };
    await launch();
    assert.deepEqual(mode(), OFFLINE);
    await act(async () => t.mock.timers.tick(60_000));
    assert.deepEqual(mode(), { ...LOCKED_OUT, isOfflineLocked: true });
    assert.equal(events.at(-1), "close");
});

test("offline access lasts longer than the longest browser timer", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    readClock = Date.now;
    check = async () => {
        throw offline();
    };
    await launch();
    // Advance in steps, because one tick runs only the timers that exist.
    const passDays = async (days: number) => {
        for (let day = 0; day < days; day += 1) {
            await act(async () => t.mock.timers.tick(DAY));
        }
    };
    await passDays(29);
    assert.deepEqual(mode(), OFFLINE);
    await passDays(1);
    assert.deepEqual(mode(), { ...LOCKED_OUT, isOfflineLocked: true });
});

test("a tab that signed in online locks when the server stays away", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now });
    readClock = Date.now;
    check = async () => alice;
    await launch();
    // The page confirms the account right after the sign-in.
    const confirm = () =>
        access.confirm({ ...api.getServerIdentity(), userId: "alice" }, alice);
    await act(async () => void (await confirm()));
    const passDays = async (days: number) => {
        for (let day = 0; day < days; day += 1) {
            await act(async () => t.mock.timers.tick(DAY));
        }
    };
    await passDays(20);
    await act(async () => void (await confirm()));
    check = async () => {
        throw offline();
    };
    await passDays(29);
    assert.deepEqual(mode(), ONLINE);
    await passDays(1);
    assert.deepEqual(mode(), { ...LOCKED_OUT, isOfflineLocked: true });
    assert.equal(events.at(-1), "close");

    // The locked page finds the server again by itself.
    check = async () => alice;
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.deepEqual(mode(), ONLINE);
});

test("a failed removal still signs out and is reported", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    check = async () => alice;
    mock.method(api, "logout", async () => undefined);
    const blocked = new Promise<void>(() => {});
    const refused = () => Promise.reject(new Error("Storage failed"));
    for (const [fail, removeDeviceFiles, isSettled] of [
        [refused, true, false],
        [refused, false, true],
        [() => blocked, true, false],
    ] as const) {
        removal = fail;
        await launch();
        let result: boolean | undefined;
        await act(async () => {
            void auth
                .logout({ removeDeviceFiles })
                .then((settled) => (result = settled));
        });
        assert.deepEqual(mode(), LOCKED_OUT);
        await act(async () => t.mock.timers.tick(15_000));
        assert.equal(result, isSettled);
        await act(async () => root.unmount());
    }
    await launch();
});

test("sign-out applies the choice about saved music", async () => {
    check = async () => alice;
    mock.method(api, "logout", async () => undefined);
    for (const removeDeviceFiles of [undefined, true]) {
        await launch();
        await act(async () => auth.logout({ removeDeviceFiles }));
        assert.equal(events.at(-1), `remove ${removeDeviceFiles ?? false}`);
        assert.deepEqual(mode(), LOCKED_OUT);
        if (!removeDeviceFiles) await act(async () => root.unmount());
    }
});
