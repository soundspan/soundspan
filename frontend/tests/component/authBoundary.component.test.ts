import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";

GlobalRegistrator.register();
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());
const router = { push: mock.fn() };
mock.module("next/navigation", {
    namedExports: { usePathname: () => "/library", useRouter: () => router },
});

test("offline logout immediately clears the protected view and cached data", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { AuthProvider, useAuth } = await import("../../lib/auth-context");
    const { getQueryClient } = await import("../../lib/query-client");
    const { api } = await import("../../lib/api");
    api.setToken("access", "pair");
    t.mock.method(api, "getCurrentUser", async () => ({
        id: "u",
        username: "user",
        role: "user",
        createdAt: "",
    }));
    const remote = Promise.withResolvers<void>();
    t.mock.method(api, "logout", () => remote.promise);
    const rootEl = document.createElement("div");
    const root = createRoot(rootEl);
    t.after(() => act(() => root.unmount()));
    function View() {
        const { user, logout } = useAuth();
        return React.createElement(
            "button",
            { onClick: logout },
            user?.id ?? "guest",
        );
    }
    await act(async () => {
        root.render(
            React.createElement(AuthProvider, null, React.createElement(View)),
        );
    });
    assert.equal(rootEl.textContent, "u");
    getQueryClient().setQueryData(["private"], 1);
    act(() => rootEl.querySelector("button")!.click());
    const visible = rootEl.textContent;
    const cached = getQueryClient().getQueryData(["private"]);
    await act(async () => {
        remote.reject(new Error("offline"));
    });
    assert.equal(visible, "guest");
    assert.equal(cached, undefined);
    assert.equal(router.push.mock.calls.at(-1)?.arguments[0], "/login");
});

test("a delayed startup check cannot sign out a newer login", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { AuthProvider, useAuth } = await import("../../lib/auth-context");
    const { api } = await import("../../lib/api");
    const check = Promise.withResolvers<never>();
    const startup = t.mock.method(api, "getCurrentUser", () => check.promise);
    t.mock.method(api, "get", async () => ({ hasAccount: true }));
    t.mock.method(api, "login", async () => ({
        id: "new",
        username: "new",
        role: "user",
    }));
    const el = document.createElement("div");
    const root = createRoot(el);
    t.after(() => act(() => root.unmount()));
    function View() {
        const { user, login, isLoading } = useAuth();
        return React.createElement(
            "button",
            { onClick: () => login("new", "fixture") },
            isLoading ? "checking" : (user?.id ?? "guest"),
        );
    }
    await act(async () => {
        root.render(
            React.createElement(AuthProvider, null, React.createElement(View)),
        );
    });
    await act(async () => el.querySelector("button")!.click());
    await act(async () => check.reject(new Error("expired")));
    assert.equal(startup.mock.calls[0].arguments[0]?.aborted, true);
    assert.equal(el.textContent, "new");
    assert.equal(router.push.mock.calls.at(-1)?.arguments[0], "/");
});

test("a queued rotation cannot adopt a later login during startup", async (t) => {
    const { createRoot } = await import("react-dom/client");
    const { AuthProvider, useAuth } = await import("../../lib/auth-context");
    const { api } = await import("../../lib/api");
    const response = Promise.withResolvers<Response>();
    t.mock.method(globalThis, "fetch", () => response.promise);
    api.setToken("old", "oldpair");
    const el = document.createElement("div");
    const root = createRoot(el);
    t.after(() => act(() => root.unmount()));
    function View() {
        return React.createElement("span", null, useAuth().user?.id ?? "guest");
    }
    await act(async () => {
        root.render(
            React.createElement(AuthProvider, null, React.createElement(View)),
        );
    });
    localStorage.setItem("auth_token", "new");
    localStorage.setItem("refresh_token", "newpair");
    t.mock.method(api, "request", async () => ({ hasAccount: true }));
    await act(async () => {
        window.dispatchEvent(
            new StorageEvent("storage", {
                key: "auth_token",
                storageArea: localStorage,
                oldValue: "old",
                newValue: "rotated",
            }),
        );
        response.resolve(Response.json({ id: "old-user" }));
    });
    assert.equal(el.textContent, "guest");
    assert.equal(localStorage.getItem("auth_token"), "new");
});
