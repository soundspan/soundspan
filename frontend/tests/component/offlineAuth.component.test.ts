import assert from "node:assert/strict";
import { after, afterEach, beforeEach, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
import type { Root } from "react-dom/client";

GlobalRegistrator.register({ url: "http://localhost/on-this-device" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

const DAY = 24 * 60 * 60 * 1000;
const alice = { id: "alice", username: "alice", role: "user" };
const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });
/** The API client removes the tokens when the server rejects them. */
const rejectSession = () => {
    api.clearToken();
    return httpError(401);
};
const offline = () => new TypeError("Failed to fetch");

let pathname = "/library";
let account: { user: typeof alice; scope: string; remainingMs: number } | null;
const events: string[] = [];
const push = mock.fn();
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
            events.push(`open ${scope}`);
        },
        closeDeviceLibrary: () => events.push("close"),
        deviceAccess: {
            findOfflineAccount: async () => account,
            reject: async () => events.push("reject"),
            signOut: async (keep: boolean) => events.push(`signOut ${keep}`),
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
    account = { user: alice, scope: "scope", remainingMs: 30 * DAY };
    events.length = 0;
    push.mock.resetCalls();
    api.setToken("access", "pair");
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
    ["a token that cannot be renewed yet", httpError(401)],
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
        assert.deepEqual(events, ["open scope"]);
        assert.equal(push.mock.callCount(), 0);
        await assert.rejects(api.get("/playback-state"), TypeError);
        assert.equal(send.mock.callCount(), 0);
    });
}

test("a rejected session locks saved music even when it exists", async () => {
    check = async () => {
        throw rejectSession();
    };
    mock.method(api, "request", async () => ({ hasAccount: true }));
    await launch();
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.deepEqual(events, ["close", "reject"]);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("a session without offline access goes to sign-in", async () => {
    account = null;
    check = async () => {
        throw offline();
    };
    mock.method(api, "request", check);
    await launch();
    assert.deepEqual(mode(), LOCKED_OUT);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("the offline page stays locked instead of redirecting in a loop", async () => {
    account = null;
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

test("reconnecting restores the session of the same account", async () => {
    check = async () => {
        throw offline();
    };
    await launch();
    await act(async () => window.dispatchEvent(new Event("online")));
    assert.deepEqual(mode(), OFFLINE);
    const { SERVER_RECONNECTED_EVENT, isOfflineLibrary } =
        await import("../../lib/deviceLibrary/connection");
    const onReconnect = mock.fn();
    window.addEventListener(SERVER_RECONNECTED_EVENT, onReconnect, {
        once: true,
    });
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
    assert.equal(onReconnect.mock.callCount(), 1);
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
    assert.deepEqual(events.slice(1), ["close", "reject"]);
    assert.equal(push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("offline access ends while the app stays open", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    account = { user: alice, scope: "scope", remainingMs: 60_000 };
    check = async () => {
        throw offline();
    };
    await launch();
    assert.deepEqual(mode(), OFFLINE);
    await act(async () => t.mock.timers.tick(60_000));
    assert.deepEqual(mode(), { ...LOCKED_OUT, isOfflineLocked: true });
    assert.equal(events.at(-1), "close");
});

test("sign-out applies the choice about saved music", async () => {
    check = async () => alice;
    mock.method(api, "logout", async () => undefined);
    for (const keepDeviceFiles of [true, false]) {
        await launch();
        await act(async () => auth.logout({ keepDeviceFiles }));
        assert.equal(events.at(-1), `signOut ${keepDeviceFiles}`);
        assert.deepEqual(mode(), LOCKED_OUT);
        if (keepDeviceFiles) await act(async () => root.unmount());
    }
});
