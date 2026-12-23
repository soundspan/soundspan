import assert from "node:assert/strict";
import { after, beforeEach, mock, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { toast } from "sonner";
import type { StationSettings } from "../../lib/api/station";
import type { StationStatus } from "../../lib/station/station-context";

GlobalRegistrator.register({ url: "http://localhost/radio" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

const stored: StationSettings = {
    familiarity: 50,
    energy: null,
    sources: "LIBRARY",
};
const server = {
    settings: stored,
    fails: false,
    /** Holds a save back until the test releases it. */
    save: undefined as (() => Promise<void>) | undefined,
    saves: [] as StationSettings[],
};
const errors: string[] = [];
mock.method(toast, "error", (message: string) => errors.push(message));
const api = {
    captureSession: () => () => true,
    getStationSettings: async () => server.settings,
    saveStationSettings: async (settings: StationSettings) => {
        server.saves.push(settings);
        await server.save?.();
        if (server.fails) throw new Error("offline");
        server.settings = settings;
        return settings;
    },
};
const calls: string[] = [];
let holds = 0;
const station = {
    status: "off" as StationStatus,
    start: async () => void calls.push("start"),
    stop: () => void calls.push("stop"),
    retune: (sources: string) => void calls.push(`retune ${sources}`),
    holdTuning: () => {
        holds += 1;
        return () => void (holds -= 1);
    },
};
const auth = { user: { id: "alice" } };
mock.module("@/lib/api", { exports: { api } });
mock.module("@/lib/auth-context", { exports: { useAuth: () => auth } });
mock.module("@/lib/station/station-context", {
    exports: { useStation: () => station },
});

beforeEach(() => {
    server.settings = stored;
    server.fails = false;
    server.save = undefined;
    holds = 0;
    server.saves = [];
    errors.length = 0;
    calls.length = 0;
    station.status = "off";
});

const settle = (ms = 10) =>
    React.act(async () => {
        await wait(ms);
    });
/** Longer than the pause before a save. */
const saved = () => settle(600);

const createClient = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

async function mount(
    t: TestContext,
    showTuning = true,
    client = createClient(),
) {
    const { createRoot } = await import("react-dom/client");
    const { StationCard } =
        await import("../../features/station/components/StationCard");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const unmount = () => React.act(async () => root.unmount());
    t.after(async () => {
        await unmount();
        client.clear();
        container.remove();
    });
    await React.act(async () =>
        root.render(
            React.createElement(
                QueryClientProvider,
                { client },
                React.createElement(StationCard, { showTuning }),
            ),
        ),
    );
    await settle();
    return { unmount };
}

const button = (name: string) =>
    Array.from(document.querySelectorAll("button")).find(
        (node) => node.textContent === name,
    );
const press = (name: string) =>
    React.act(async () => {
        assert.ok(button(name), `button ${name}`);
        button(name)?.click();
    });
const isPressed = (name: string) =>
    button(name)?.getAttribute("aria-pressed") === "true";
function slider(label: string): HTMLInputElement {
    const node = Array.from(document.querySelectorAll("label")).find(
        (item) => item.textContent === label,
    );
    const input = document.getElementById(node?.htmlFor ?? "");
    assert.ok(input instanceof HTMLInputElement, `slider ${label}`);
    return input;
}
async function slide(label: string, value: number) {
    const input = slider(label);
    const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
    )?.set;
    await React.act(async () => {
        setter?.call(input, String(value));
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

test("quick changes save once and then retune the station", async (t) => {
    await mount(t);
    await slide("Variety", 60);
    await slide("Variety", 80);
    await slide("Energy", 20);
    await press("All sources");
    assert.equal(server.saves.length, 0);
    await saved();
    assert.deepEqual(server.saves, [
        { familiarity: 20, energy: 20, sources: "ALL" },
    ]);
    assert.deepEqual(calls, ["retune ALL"]);
    assert.equal(slider("Variety").value, "80");
    assert.equal(isPressed("All sources"), true);
});

test("Any energy is a stated choice that the slider ends", async (t) => {
    await mount(t);
    assert.equal(isPressed("Any energy"), true);
    assert.equal(slider("Energy").getAttribute("aria-valuetext"), "Any");
    await slide("Energy", 100);
    assert.equal(isPressed("Any energy"), false);
    assert.equal(slider("Energy").getAttribute("aria-valuetext"), "Energetic");
    await press("Any energy");
    await saved();
    assert.deepEqual(server.saves, [stored]);
});

test("a failed save returns to the stored tuning and leaves the station", async (t) => {
    await mount(t);
    server.fails = true;
    await slide("Variety", 100);
    await saved();
    assert.equal(slider("Variety").value, "50");
    assert.deepEqual(calls, []);
    assert.equal(errors.length, 1);
});

test("an earlier save leaves a newer change alone", async (t) => {
    await mount(t);
    const releases: (() => void)[] = [];
    server.save = () => new Promise((resolve) => releases.push(resolve));
    const release = async () => {
        await React.act(async () => releases.shift()?.());
        await settle();
    };
    await slide("Variety", 60);
    await saved();
    await slide("Variety", 100);
    // The second save waits for the first one.
    await saved();
    assert.equal(server.saves.length, 1);
    await release();
    assert.equal(slider("Variety").value, "100");
    assert.equal(server.saves.length, 2);
    assert.equal(holds, 1);
    server.fails = true;
    await release();
    // Only the newest save decides what the controls show in the end.
    assert.equal(slider("Variety").value, "60");
    assert.equal(holds, 0);
});

for (const fails of [false, true]) {
    test(`returning during a slow save keeps the edits when it ${fails ? "fails" : "succeeds"}`, async (t) => {
        const client = createClient();
        const releases: (() => void)[] = [];
        server.save = () => new Promise((resolve) => releases.push(resolve));
        const first = await mount(t, true, client);
        await slide("Variety", 100);
        await first.unmount();
        await settle();
        assert.equal(server.saves.length, 1);
        await mount(t, true, client);
        assert.equal(slider("Variety").value, "100");
        await press("All sources");
        await saved();
        server.fails = fails;
        await React.act(async () => releases.shift()?.());
        await settle();
        // The second save holds both edits.
        assert.deepEqual(server.saves[1], {
            familiarity: 0,
            energy: null,
            sources: "ALL",
        });
        await React.act(async () => releases.shift()?.());
        await settle();
        assert.equal(slider("Variety").value, fails ? "50" : "100");
        assert.equal(isPressed("All sources"), !fails);
        assert.equal(holds, 0);
    });
}

test("the ends of the slider promise a tendency, not a guarantee", async (t) => {
    await mount(t);
    await slide("Variety", 0);
    const text = () => slider("Variety").getAttribute("aria-valuetext");
    assert.equal(text(), "Mostly familiar");
    await slide("Variety", 100);
    assert.equal(text(), "Mostly discovery");
});

test("leaving the page saves the last change", async (t) => {
    const { unmount } = await mount(t);
    await slide("Variety", 0);
    await unmount();
    await settle();
    assert.equal(server.saves[0]?.familiarity, 100);
    assert.deepEqual(calls, ["retune LIBRARY"]);
});

test("the card starts and stops the station and says what it does", async (t) => {
    await mount(t, false);
    assert.equal(document.querySelectorAll("input").length, 0);
    assert.equal(document.querySelector("a")?.getAttribute("href"), "/radio");
    await press("Play my station");
    assert.deepEqual(calls, ["start"]);
});

test("a running station can be turned off", async (t) => {
    station.status = "exhausted";
    await mount(t);
    const status = document.querySelector("[role=status]")?.textContent ?? "";
    assert.equal(status.includes("no more songs"), true);
    await press("Turn off my station");
    assert.deepEqual(calls, ["stop"]);
});
