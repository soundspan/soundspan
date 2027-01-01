import assert from "node:assert/strict";
import { after, mock, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";

GlobalRegistrator.register({ url: "http://localhost/admin" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

let loadUsers: () => Promise<unknown>;
mock.module("@/lib/api", {
    exports: {
        api: {
            get: (path: string) => {
                assert.equal(path, "/auth/users");
                return loadUsers();
            },
        },
    },
});
const users = async () => [
    { id: "a", username: "anna" },
    { id: "b", username: "ben" },
];

async function mount(t: TestContext, userId: string | null) {
    const { createRoot } = await import("react-dom/client");
    const { AudiobookshelfProgressRow } =
        await import("../../features/settings/components/sections/AudiobookshelfProgressRow");
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    });
    const onChange = mock.fn((_userId: string | null) => {});
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    t.after(async () => {
        await React.act(async () => root.unmount());
        client.clear();
        host.remove();
    });
    const row = React.createElement(AudiobookshelfProgressRow, {
        userId,
        onChange,
    });
    await React.act(async () =>
        root.render(React.createElement(QueryClientProvider, { client }, row)),
    );
    for (let i = 0; i < 100 && host.textContent?.includes("Loading"); i += 1)
        await React.act(() => new Promise((done) => setTimeout(done, 10)));
    const select = host.querySelector("select");
    assert.ok(select);
    const choose = (value: string) =>
        React.act(async () => {
            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
        });
    const shown = () => select.selectedOptions[0]?.textContent;
    return { client, host, select, onChange, choose, shown };
}

test("the admin can name a user or nobody", async (t) => {
    loadUsers = users;
    const { select, onChange, choose, shown } = await mount(t, "b");
    assert.equal(shown(), "ben");
    assert.deepEqual(
        [...select.options].map(({ textContent }) => textContent),
        ["Nobody", "anna", "ben"],
    );

    await choose("a");
    await choose("");
    assert.deepEqual(
        onChange.mock.calls.map((call) => call.arguments[0]),
        ["a", null],
    );
});

test("a deleted user does not show as nobody", async (t) => {
    loadUsers = users;
    const { shown } = await mount(t, "deleted");
    assert.equal(shown(), "Deleted user");
});

test("a failed user list does not claim that nobody is named", async (t) => {
    loadUsers = async () => {
        throw new Error("offline");
    };
    const { host, select, shown } = await mount(t, "b");
    assert.equal(select.disabled, true);
    assert.equal(shown(), "Not available");
    assert.match(host.textContent ?? "", /could not be loaded/);
});

test("a failed refresh does not leave old names to choose from", async (t) => {
    loadUsers = users;
    const { client, select, shown } = await mount(t, "b");
    assert.equal(shown(), "ben");
    loadUsers = async () => {
        throw new Error("offline");
    };
    await React.act(async () => {
        await client.invalidateQueries({ queryKey: ["admin-users"] });
        await new Promise((done) => setTimeout(done, 10));
    });
    assert.equal(select.disabled, true);
    assert.equal(shown(), "Not available");
});
