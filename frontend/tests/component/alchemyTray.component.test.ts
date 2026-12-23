import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type {
    AlchemyView,
    TravelView,
} from "../../components/vibe/useVibeMode";

/** Interaction and accessibility of the alchemy controls in a real DOM. */

GlobalRegistrator.register();
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
after(() => GlobalRegistrator.unregister());

mock.module("@/lib/api", { namedExports: { api: {} } });

const noop = () => undefined;

function alchemyView(overrides: Partial<AlchemyView> = {}): AlchemyView {
    const base = { artist: "Artist", weight: 1, onMap: true };
    return {
        ingredients: [
            { ...base, id: "i1", title: "Calm Song", polarity: "more" },
            { ...base, id: "i2", title: "Harsh Song", polarity: "less" },
        ],
        results: [],
        loading: false,
        error: null,
        hasBlended: false,
        blendBlocker: null,
        quantiles: null,
        remove: noop,
        setWeight: noop,
        setPolarity: noop,
        blend: noop,
        play: noop,
        clear: noop,
        ...overrides,
    };
}

async function mount(element: React.ReactElement) {
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    await React.act(async () => root.render(element));
    return {
        container,
        button(name: string): HTMLButtonElement {
            const match = [...container.querySelectorAll("button")].find(
                (item) => item.textContent?.trim() === name,
            );
            if (!match) throw new Error(`No button named ${name}`);
            return match;
        },
        async unmount() {
            await React.act(async () => root.unmount());
            container.remove();
        },
    };
}

async function mountTray(overrides: Partial<AlchemyView> = {}) {
    const { AlchemyTray } = await import("../../components/vibe/AlchemyTray");
    return mount(
        React.createElement(AlchemyTray, { view: alchemyView(overrides) }),
    );
}

test("each ingredient has a named direction group with one pressed option", async () => {
    const tray = await mountTray();
    const groups = [...tray.container.querySelectorAll('[role="group"]')];

    assert.deepEqual(
        groups.map((group) => group.getAttribute("aria-label")),
        ["Direction for Calm Song", "Direction for Harsh Song"],
    );
    const pressed = (name: string) =>
        tray.button(name).getAttribute("aria-pressed");
    assert.equal(pressed("More like Calm Song"), "true");
    assert.equal(pressed("Less like Calm Song"), "false");
    assert.equal(pressed("More like Harsh Song"), "false");
    assert.equal(pressed("Less like Harsh Song"), "true");
    await tray.unmount();
});

test("choosing a direction reports the track and the new direction", async () => {
    const calls: unknown[][] = [];
    const tray = await mountTray({
        setPolarity: (...args) => calls.push(args),
    });

    await React.act(async () => tray.button("Less like Calm Song").click());

    assert.deepEqual(calls, [["i1", "less"]]);
    await tray.unmount();
});

test("a blocked blend is disabled and described by its reason", async () => {
    const tray = await mountTray({
        blendBlocker: "Set at least one track to More like.",
    });
    const blend = tray.button("Blend");

    assert.equal(blend.disabled, true);
    const reason = document.getElementById(
        blend.getAttribute("aria-describedby") ?? "",
    );
    assert.equal(reason?.textContent, "Set at least one track to More like.");
    assert.equal(
        tray.container.querySelector('[role="status"]')?.textContent,
        "",
    );
    await tray.unmount();
});

test("the empty state tells a blend without matches from no blend yet", async () => {
    const cases: Array<[Partial<AlchemyView>, RegExp]> = [
        [{ hasBlended: false }, /^Not blended yet/],
        [{ hasBlended: true }, /^No matches for this blend/],
        [{ loading: true }, /^$/],
        [{ error: "Down" }, /^$/],
    ];
    for (const [overrides, expected] of cases) {
        const tray = await mountTray(overrides);
        const status = tray.container.querySelector('[role="status"]');
        assert.match(status?.textContent ?? "missing", expected);
        const alert = tray.container.querySelector('[role="alert"]');
        assert.equal(alert?.textContent, overrides.error ?? undefined);
        await tray.unmount();
    }
});

test("the Travel panel offers its current track to a blend", async () => {
    const { TravelPanel } = await import("../../components/vibe/TravelPanel");
    let added = 0;
    const view: TravelView = {
        currentId: "t1",
        currentTitle: "Calm Song",
        breadcrumbTitles: [{ id: "t1", title: "Calm Song" }],
        direction: "any",
        onMapNeighbors: [],
        offMapNeighbors: [],
        loading: false,
        error: null,
        quantiles: null,
        originFeatures: null,
        setDirection: noop,
        navigate: noop,
        queue: noop,
        addToBlend: () => added++,
        close: noop,
    };
    const panel = await mount(React.createElement(TravelPanel, { view }));

    await React.act(async () =>
        panel.button("Add to blend: Calm Song").click(),
    );

    assert.equal(added, 1);
    await panel.unmount();
});
