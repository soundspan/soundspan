import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";
import { createPlaybackStorageKeys } from "../../lib/playbackStorage";

GlobalRegistrator.register();
(
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const auth = { user: { id: "one" }, isLoading: true };
mock.module("@/lib/auth-context", { exports: { useAuth: () => auth } });
after(() => GlobalRegistrator.unregister());

test("defers an update for the active listener and ignores unowned play intent", async () => {
    const { createRoot } = await import("react-dom/client");
    const { ServiceWorkerRegistration } =
        await import("../../components/ServiceWorkerRegistration");
    const root = createRoot(document.createElement("div"));
    const send = mock.fn();
    const installing = new EventTarget();
    const detach = mock.method(installing, "removeEventListener");
    const registration = Object.assign(new EventTarget(), {
        waiting: { postMessage: send },
        installing,
        scope: "/",
    });
    const serviceWorker = Object.assign(new EventTarget(), {
        register: mock.fn(async () => registration),
    });
    Object.defineProperty(navigator, "serviceWorker", {
        value: serviceWorker,
        configurable: true,
    });
    Object.defineProperty(document, "hidden", {
        value: false,
        configurable: true,
    });
    const render = () =>
        act(async () => root.render(createElement(ServiceWorkerRegistration)));
    const visible = () => document.dispatchEvent(new Event("visibilitychange"));
    try {
        await render();
        assert.equal(send.mock.callCount(), 0);
        registration.dispatchEvent(new Event("updatefound"));
        const playing = createPlaybackStorageKeys("one").IS_PLAYING;
        assert.ok(playing);
        localStorage.setItem(playing.current, "true");
        auth.isLoading = false;
        await render();
        visible();
        assert.equal(send.mock.callCount(), 0);
        auth.user = { id: "two" };
        localStorage.setItem("soundspan_is_playing", "true");
        await render();
        visible();
        assert.equal(serviceWorker.register.mock.callCount(), 1);
        assert.deepEqual(
            send.mock.calls.map((call) => call.arguments),
            [[{ type: "SKIP_WAITING" }]],
        );
    } finally {
        await act(async () => root.unmount());
        Reflect.deleteProperty(navigator, "serviceWorker");
        Reflect.deleteProperty(document, "hidden");
    }
    visible();
    assert.equal(send.mock.callCount(), 1);
    assert.ok(
        detach.mock.calls.some((call) => call.arguments[0] === "statechange"),
    );
});

test("defers an update while this tab saves music", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { deviceLibrary } = await import("../../lib/deviceLibrary/runtime");
    const { ServiceWorkerRegistration } =
        await import("../../components/ServiceWorkerRegistration");
    let isTransferring = true;
    t.mock.method(deviceLibrary, "isTransferring", () => isTransferring);
    const send = mock.fn();
    const registration = Object.assign(new EventTarget(), {
        waiting: { postMessage: send },
        installing: null,
        scope: "/",
    });
    Object.defineProperty(navigator, "serviceWorker", {
        value: Object.assign(new EventTarget(), {
            register: async () => registration,
        }),
        configurable: true,
    });
    auth.user = { id: "saving" };
    auth.isLoading = false;
    const root = createRoot(document.createElement("div"));
    try {
        await act(async () =>
            root.render(createElement(ServiceWorkerRegistration)),
        );
        assert.equal(send.mock.callCount(), 0);
        isTransferring = false;
        document.dispatchEvent(new Event("visibilitychange"));
        assert.equal(send.mock.callCount(), 1);
    } finally {
        await act(async () => root.unmount());
        Reflect.deleteProperty(navigator, "serviceWorker");
    }
});

test("defers an update while another tab saves music", async () => {
    const { createRoot } = await import("react-dom/client");
    const { ServiceWorkerRegistration } =
        await import("../../components/ServiceWorkerRegistration");
    let isHeldByOtherTab = true;
    const send = mock.fn();
    const waiting = Object.assign(new EventTarget(), {
        state: "installed",
        postMessage: send,
    });
    const registration = Object.assign(new EventTarget(), {
        waiting,
        installing: null,
        scope: "/",
    });
    Object.defineProperty(navigator, "serviceWorker", {
        value: Object.assign(new EventTarget(), {
            register: async () => registration,
        }),
        configurable: true,
    });
    Object.defineProperty(navigator, "locks", {
        value: {
            request: async (
                _name: string,
                _options: object,
                work: (lock: object | null) => Promise<boolean>,
            ) => work(isHeldByOtherTab ? null : {}),
        },
        configurable: true,
    });
    auth.user = { id: "other-tab" };
    auth.isLoading = false;
    const root = createRoot(document.createElement("div"));
    try {
        await act(async () =>
            root.render(createElement(ServiceWorkerRegistration)),
        );
        assert.equal(send.mock.callCount(), 0);
        isHeldByOtherTab = false;
        document.dispatchEvent(new Event("visibilitychange"));
        assert.equal(send.mock.callCount(), 1);
    } finally {
        waiting.state = "activated";
        waiting.dispatchEvent(new Event("statechange"));
        await act(async () => root.unmount());
        Reflect.deleteProperty(navigator, "serviceWorker");
        Reflect.deleteProperty(navigator, "locks");
    }
});

test("a failed registration is tried again until it works", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { ServiceWorkerRegistration } =
        await import("../../components/ServiceWorkerRegistration");
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const registration = Object.assign(new EventTarget(), {
        waiting: null,
        installing: null,
        scope: "/",
    });
    let failures = 2;
    const register = mock.fn(async () => {
        if (failures-- > 0) throw new Error("Registration failed");
        return registration;
    });
    Object.defineProperty(navigator, "serviceWorker", {
        value: Object.assign(new EventTarget(), { register }),
        configurable: true,
    });
    const root = createRoot(document.createElement("div"));
    try {
        await act(async () =>
            root.render(createElement(ServiceWorkerRegistration)),
        );
        assert.equal(register.mock.callCount(), 1);
        for (const delayMs of [5_000, 30_000, 10 * 60_000]) {
            await act(async () => t.mock.timers.tick(delayMs));
        }
        assert.equal(register.mock.callCount(), 3);
    } finally {
        await act(async () => root.unmount());
        Reflect.deleteProperty(navigator, "serviceWorker");
    }
});
