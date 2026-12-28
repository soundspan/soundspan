import type { Page } from "@playwright/test";

/** Space that the desktop window buttons take from the page, in CSS pixels. */
export interface WindowButtons {
    left: number;
    right: number;
    height: number;
}

/**
 * Serve the stylesheets as an installed desktop window sees them. Headless
 * Chromium has no window buttons, so put their geometry in place of the
 * browser's `titlebar-area-*` values and turn the display mode on.
 */
export async function showWindowButtons(page: Page, buttons: WindowButtons) {
    const area: Record<string, string> = {
        x: `${buttons.left}px`,
        y: "0px",
        width: `calc(100vw - ${buttons.left + buttons.right}px)`,
        height: `${buttons.height}px`,
    };
    await page.route("**/*.css", async (route) => {
        const response = await route.fetch();
        const css = (await response.text())
            .replace(
                /env\(\s*titlebar-area-(x|y|width|height)\s*(?:,[^()]*)?\)/g,
                (_, name: string) => area[name],
            )
            .replace(
                /\(\s*display-mode:\s*window-controls-overlay\s*\)/g,
                "(min-width: 0)",
            );
        await route.fulfill({ response, body: css });
    });
}

/**
 * Read what is beside and under the window buttons. A drag area takes every
 * click inside its box, whatever is stacked above it, so no control may start
 * there.
 */
export async function readTitlebar(page: Page, { height }: WindowButtons) {
    return page.evaluate((bottom) => {
        const controls = new Set<string>();
        for (let y = bottom - 1; y > 0; y -= 4) {
            for (let x = 1; x < innerWidth; x += 4) {
                const control = document
                    .elementFromPoint(x, y)
                    ?.closest(
                        "a, button, input, [role='dialog'], [role='status']",
                    );
                if (!control) continue;
                // The logo font reaches above its link, which takes no clicks away.
                // A full-screen backdrop is a button too, but not a target here.
                const box = control.getBoundingClientRect();
                if (box.top >= bottom || box.width >= innerWidth) continue;
                controls.add(
                    control.getAttribute("aria-label") ||
                        control.getAttribute("title") ||
                        control.textContent?.trim() ||
                        control.tagName,
                );
            }
        }
        const dragAreas = [...document.querySelectorAll("*")]
            .filter(
                (node) =>
                    getComputedStyle(node).getPropertyValue(
                        "-webkit-app-region",
                    ) === "drag",
            )
            .map((node) => {
                const { x, y, width, height } = node.getBoundingClientRect();
                return { x, y, width, height };
            });
        return { controls: [...controls], dragAreas };
    }, height);
}
