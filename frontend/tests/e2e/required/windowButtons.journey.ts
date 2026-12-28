import { expect, test, type Locator, type Page } from "@playwright/test";
import { fixtureApi, openQueue, tracks } from "./browserFixture";
import {
    readTitlebar,
    showWindowButtons,
    type WindowButtons,
} from "./titlebar";

const windows: WindowButtons = { left: 0, right: 200, height: 33 };
const mac: WindowButtons = { left: 80, right: 70, height: 33 };

const vibeMap = {
    tracks: tracks.map((track, index) => ({
        id: track.id,
        x: 0.4 + index * 0.2,
        y: 0.5,
        title: track.title,
        artist: track.artist.name,
        artistId: track.artist.id,
        albumId: track.album.id,
        coverUrl: null,
        dominantMood: "moodHappy",
        moodScore: 1,
        moods: {},
        energy: 0.5,
        valence: 0.5,
    })),
    trackCount: tracks.length,
    computedAt: "2026-01-01T00:00:00.000Z",
};

/** Replace answers of the fixture API. */
async function answer(page: Page, replies: Record<string, object>) {
    for (const [path, json] of Object.entries(replies)) {
        await page.route(`**/api/${path}`, (route) => route.fulfill({ json }));
    }
}

async function openWindow(page: Page, buttons: WindowButtons) {
    await page.setViewportSize({ width: 1440, height: 800 });
    await showWindowButtons(page, buttons);
    await openQueue(page);
}

/** Wait until a control has stopped moving, so an opening slide cannot hide a fault. */
const settled = (control: Locator) => control.click({ trial: true });

/** Only the free space beside the window buttons moves the window. */
async function expectClear(page: Page, buttons: WindowButtons) {
    const width = page.viewportSize()!.width - buttons.left - buttons.right;
    await expect
        .poll(() => readTitlebar(page, buttons))
        .toEqual({
            controls: [],
            dragAreas: [
                { x: buttons.left, y: 0, width, height: buttons.height },
            ],
        });
}

/** Where the top bar, its right-hand button and the page content are. */
async function readLayout(page: Page) {
    return page.evaluate(() => {
        const bar = document.querySelector("header")!;
        const main = document.querySelector("main")!.getBoundingClientRect();
        const last = [...bar.querySelectorAll("button")].at(-1)!;
        return {
            barHeight: bar.getBoundingClientRect().height,
            rightGap: innerWidth - last.getBoundingClientRect().right,
            contentTop: main.top,
        };
    });
}

// The controls start 8px below the edge of the bar, so it moves down by less
// than the height of the window buttons.
const offset = windows.height - 8;

for (const [side, buttons] of [
    ["right", windows],
    ["left", mac],
] as const) {
    test(`the top bar sits below window buttons on the ${side}`, async ({
        page,
    }) => {
        await openWindow(page, buttons);
        // Chrome does not make an app window narrower than about 500px.
        for (const [width, barHeight, rightGap] of [
            [1440, 64 + offset, 20],
            [1025, 64 + offset, 20],
            [500, 58 + offset, 12],
        ]) {
            await page.setViewportSize({ width, height: 800 });
            await expect
                .poll(() => readLayout(page))
                .toEqual({ barHeight, rightGap, contentTop: barHeight });
            await expectClear(page, buttons);
        }
    });
}

const setTextSize = (page: Page, size: number) =>
    page.addStyleTag({ content: `html { font-size: ${size}px }` });

test("the top bar clears the window buttons at any text size", async ({
    page,
}) => {
    await openWindow(page, windows);
    // The bar keeps its height while its controls follow the browser font size.
    for (const size of [12, 20, 24]) {
        await setTextSize(page, size);
        await expectClear(page, windows);
    }
});

test("a browser tab keeps its layout and has no drag area", async ({
    page,
}) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await openQueue(page);
    expect(await readLayout(page)).toEqual({
        barHeight: 64,
        rightGap: 20,
        contentTop: 64,
    });
    expect((await readTitlebar(page, windows)).dragAreas).toEqual([]);
    await setTextSize(page, 24);
    expect((await readLayout(page)).barHeight).toBe(64);
});

test("the skip link and a toast stay below the window buttons", async ({
    page,
}) => {
    await openWindow(page, mac);
    await page.keyboard.press("Tab");
    const skip = page.getByRole("link", { name: "Skip to main content" });
    await expect(skip).toBeFocused();
    await expectClear(page, mac);

    await page.getByRole("button", { name: "Play now" }).click();
    const toast = page.getByText("Playing from queue");
    await expect(toast).toBeVisible();
    const { controls } = await readTitlebar(page, mac);
    await expect(toast).toBeVisible();
    expect(controls).toEqual([]);
});

test("menus, panels and dialogs open below the window buttons", async ({
    page,
}) => {
    await openWindow(page, windows);
    await page.setViewportSize({ width: 600, height: 800 });

    await page.getByRole("button", { name: "Open menu" }).click();
    const closeMenu = page.getByRole("button", { name: "Close menu" });
    await settled(closeMenu);
    await expectClear(page, windows);
    await closeMenu.click();

    await page.getByRole("button", { name: "Notifications" }).click();
    const closePanel = page.getByRole("button", { name: "Close", exact: true });
    await settled(closePanel);
    await expectClear(page, windows);
    await closePanel.click();

    await page.setViewportSize({ width: 1440, height: 800 });
    await page.getByRole("button", { name: "Save as Playlist" }).click();
    const dialog = page
        .getByRole("heading", { name: "Save Queue as Playlist" })
        .locator("../..");
    const box = await dialog.boundingBox();
    if (!box) throw new Error("Save dialog missing");
    // Leave room for the dialog below the buttons, but not to center it.
    const height = Math.ceil(box.height) + windows.height + 18;
    await page.setViewportSize({ width: 1440, height });
    await expect
        .poll(async () => (await dialog.boundingBox())?.y)
        .toBeGreaterThanOrEqual(windows.height);
});

test("the full-screen player opens below the window buttons", async ({
    page,
}) => {
    await openWindow(page, mac);
    await page.getByRole("button", { name: "Open overlay player" }).click();
    const minimize = page.getByRole("button", { name: "Minimize player" });
    await settled(minimize);
    await expectClear(page, mac);
    await minimize.click();
    await expect(minimize).toHaveCount(0);

    // A narrow window opens the queue in a drawer over the whole player.
    await page.setViewportSize({ width: 600, height: 800 });
    await page.getByRole("button", { name: "Open full player" }).click();
    await page.getByRole("button", { name: "Up Next", exact: true }).click();
    await settled(page.getByRole("button", { name: "Back to player" }));
    await expectClear(page, mac);
});

test("stream info stays below the window buttons in a short window", async ({
    page,
}) => {
    await openWindow(page, windows);
    await page.setViewportSize({ width: 568, height: 300 });
    await expect(
        page.getByRole("button", { name: "Open full player" }),
    ).toBeVisible();
    await page.getByRole("button", { name: /Stream info/ }).press("Enter");
    const close = page.getByRole("button", { name: "Close stream info" });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expectClear(page, windows);
});

test("the full-screen Vibe map opens below the window buttons", async ({
    page,
}) => {
    await openWindow(page, windows);
    await answer(page, {
        "system/features": { vibeEmbeddings: true, vibe: {} },
        "vibe/map": vibeMap,
        "vibe/calibration": { sampleSize: 0, quantiles: [] },
    });
    await page.goto("/vibe");
    await page.getByRole("button", { name: "Map", exact: true }).click();
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    const exit = page.getByRole("button", { name: "Exit fullscreen" });
    await settled(exit);
    await expectClear(page, windows);
});

test("the login page moves the window", async ({ page }) => {
    await showWindowButtons(page, windows);
    await fixtureApi(page);
    await page.goto("/login");
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
    await expectClear(page, windows);
});
