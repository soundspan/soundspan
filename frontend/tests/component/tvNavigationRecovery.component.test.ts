import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { DPAD_KEYS } from "../../lib/tv-utils";

GlobalRegistrator.register({ url: "http://localhost/search" });
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
after(() => GlobalRegistrator.unregister());

mock.module("@/lib/tv-utils", {
    exports: { DPAD_KEYS, useIsTV: () => true },
});

async function showPage() {
    const { createRoot } = await import("react-dom/client");
    const { useTVNavigation } = await import("../../hooks/useTVNavigation");
    let press!: (key: string) => void;
    let backs = 0;
    const onBack = () => void backs++;
    function Page({ sections }: { sections: string[] }) {
        const { containerRef, handleKeyDown } = useTVNavigation({ onBack });
        React.useEffect(() => {
            press = (key) =>
                handleKeyDown(new KeyboardEvent("keydown", { key }));
        });
        return React.createElement(
            "main",
            { ref: containerRef as React.RefObject<HTMLElement> },
            sections.map((name) =>
                React.createElement(
                    "div",
                    { key: name, "data-tv-section": name },
                    React.createElement(
                        "button",
                        { "data-tv-card": true },
                        name,
                    ),
                ),
            ),
        );
    }
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const show = (sections: string[]) =>
        React.act(async () =>
            root.render(React.createElement(Page, { sections })),
        );
    return {
        show,
        focusLast: () =>
            React.act(async () =>
                [...container.querySelectorAll("button")].at(-1)!.focus(),
            ),
        press: (key: string) => React.act(async () => press(key)),
        backs: () => backs,
        unmount: () => React.act(async () => root.unmount()),
    };
}

/** Do as browsers that report the focused card with a focusout on removal. */
function reportRemovals(parent: HTMLElement): void {
    const remove = parent.removeChild.bind(parent);
    parent.removeChild = <T extends Node>(child: T): T => {
        const focused = document.activeElement;
        if (focused && child.contains(focused))
            focused.dispatchEvent(
                new FocusEvent("focusout", { bubbles: true }),
            );
        return remove(child);
    };
}

for (const [key, focused, backs] of [
    ["ArrowDown", "songs", 0],
    ["Escape", null, 1],
] as const)
    test(`${key} works after the page removed the focused section`, async () => {
        const page = await showPage();
        await page.show(["artists", "songs", "show-all"]);
        await page.focusLast();
        assert.equal(document.activeElement?.textContent, "show-all");

        reportRemovals(document.querySelector("main")!);
        await page.show(["songs"]);
        await page.press(key);
        const target = document.activeElement?.closest("button");
        assert.equal(target?.textContent ?? null, focused);
        assert.equal(page.backs(), backs);
        await page.unmount();
    });

test("the next key finds a card when another section took the place", async () => {
    const page = await showPage();
    await page.show(["songs"]);
    await page.focusLast();

    reportRemovals(document.querySelector("main")!);
    await page.show(["top", "artists"]);
    assert.equal(document.activeElement, document.body);
    await page.press("ArrowDown");
    assert.equal(document.activeElement?.textContent, "top");
    await page.unmount();
});

test("the next key starts from the focused card after a section loads above", async () => {
    const page = await showPage();
    await page.show(["songs", "show-all"]);
    await React.act(async () =>
        document.querySelector<HTMLElement>("button")!.focus(),
    );
    await page.show(["top", "artists", "songs", "show-all"]);
    await React.act(
        () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
    );
    assert.equal(document.activeElement?.textContent, "songs");

    await page.press("ArrowDown");
    assert.equal(document.activeElement?.textContent, "show-all");
    await page.unmount();
});
