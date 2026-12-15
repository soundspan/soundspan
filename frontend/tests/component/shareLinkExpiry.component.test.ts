import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import React, { act } from "react";
GlobalRegistrator.register({ url: "http://soundspan.test" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());
const now = new Date(2030, 0, 2, 12, 0).getTime();
const link = {
    id: "one",
    token: "one",
    userId: "owner",
    resourceType: "track" as const,
    resourceId: "song",
    expiresAt: new Date(now + 60000).toISOString(),
    maxPlays: null,
    playCount: 0,
    revoked: false,
    createdAt: new Date(now).toISOString(),
    accessPath: "/api/share-links/access/one",
};
async function mount() {
    const { createRoot } = await import("react-dom/client");
    const { ShareLinkModal } =
        await import("../../components/ui/ShareLinkModal");
    const el = document.createElement("div");
    const root = createRoot(el);
    const show = (resourceId: string) =>
        act(async () => {
            root.render(
                React.createElement(ShareLinkModal, {
                    isOpen: true,
                    onClose: () => undefined,
                    resourceType: "track",
                    resourceId,
                    resourceName: "Example",
                }),
            );
        });
    await show("song");
    const button = (label: string) =>
        Array.from(el.querySelectorAll("button")).find(
            (b) => b.textContent?.trim() === label,
        );
    const change = (value: string) =>
        act(() => {
            const input = el.querySelector<HTMLInputElement>(
                "#share-link-expires-at",
            )!;
            Object.getOwnPropertyDescriptor(
                HTMLInputElement.prototype,
                "value",
            )!.set!.call(input, value);
            input.dispatchEvent(new Event("input", { bubbles: true }));
        });
    return { el, button, change, show, close: () => act(() => root.unmount()) };
}
test("requires future local time and stops copying at the deadline while open", async (t) => {
    const { api } = await import("../../lib/api");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
    t.mock.method(api, "listShareLinks", async () => [
        link,
        { ...link, id: "two", revoked: true },
    ]);
    const create = t.mock.method(api, "createShareLink", async () => link);
    const ui = await mount();
    t.after(ui.close);
    assert.equal(ui.button("Create link")?.disabled, false);
    assert.match(ui.el.textContent ?? "", /Expires/);
    assert.ok(
        ui.el.textContent?.includes(new Date(link.expiresAt).toLocaleString()),
    );
    for (const value of ["2030-01-01T12:00", "2030-01-02T12:00"]) {
        ui.change(value);
        assert.equal(ui.button("Create link")?.disabled, true);
        assert.match(ui.el.textContent ?? "", /future/);
    }
    ui.change("2030-01-02T12:01");
    await act(async () => {
        ui.button("Create link")!.click();
    });
    assert.equal(create.mock.calls[0].arguments[0]?.expiresAt, link.expiresAt);
    assert.ok(ui.button("Copy"));
    act(() => t.mock.timers.tick(60000));
    assert.equal(Boolean(ui.button("Copy")), false);
    assert.equal(ui.el.querySelector("#share-link-output"), null);
    ui.change("");
    assert.equal(ui.button("Create link")?.disabled, false);
});

test("the dialog drops a created URL when switching resources", async (t) => {
    const { api } = await import("../../lib/api");
    t.mock.method(api, "listShareLinks", async () => []);
    t.mock.method(api, "createShareLink", async () => ({
        ...link,
        expiresAt: null,
    }));
    const ui = await mount();
    t.after(ui.close);
    await act(async () => ui.button("Create link")!.click());
    assert.ok(ui.button("Copy"));
    await ui.show("different");
    assert.equal(Boolean(ui.button("Copy")), false);
});

test("refresh removes a newly created link revoked elsewhere", async (t) => {
    const { api } = await import("../../lib/api");
    const current = { ...link, expiresAt: null };
    let revoked = false;
    t.mock.method(api, "listShareLinks", async () =>
        revoked ? [] : [current],
    );
    t.mock.method(api, "createShareLink", async () => current);
    const ui = await mount();
    t.after(ui.close);
    await act(async () => ui.button("Create link")!.click());
    assert.ok(ui.button("Copy"));
    revoked = true;
    await act(async () => ui.button("Refresh")!.click());
    assert.equal(Boolean(ui.button("Copy")), false);
});

test("creation waits for the initial owner list so a late list cannot erase a new URL", async (t) => {
    const { api } = await import("../../lib/api");
    const initial = Promise.withResolvers<never[]>();
    t.mock.method(api, "listShareLinks", () => initial.promise);
    const ui = await mount();
    t.after(ui.close);
    const waiting = ui.button("Create link")?.disabled;
    await act(async () => initial.resolve([]));
    assert.equal(waiting, true);
    assert.equal(ui.button("Create link")?.disabled, false);
});

test("replacement and closing abort the previous resource's list request", async (t) => {
    const { api } = await import("../../lib/api");
    const list = t.mock.method(api, "listShareLinks", async () => []);
    const ui = await mount();
    await ui.show("next");
    const previous = list.mock.calls[0].arguments[0]?.aborted;
    const active = list.mock.calls[1].arguments[0];
    await ui.close();
    assert.equal(previous, true);
    assert.equal(active?.aborted, true);
});
