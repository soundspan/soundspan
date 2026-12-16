import { test, expect, type Page } from "@playwright/test";
import { openQueue, tracks } from "./browserFixture";
import { advancing, transport, mediaState } from "./playback";

test("native audio advances, pauses, seeks, resumes and changes tracks", async ({
    page,
}) => {
    await openQueue(page);
    await expect(page.getByText("WAV · 8/8kHz", { exact: true })).toBeVisible();
    await transport(page, "Play").click();
    await advancing(page, tracks[0].id);
    await transport(page, "Pause").click();
    await expect.poll(async () => (await mediaState(page)).paused).toBe(true);
    const stopped = await mediaState(page);
    await page.getByRole("slider", { name: "Seek" }).press("PageUp");
    await expect
        .poll(async () => (await mediaState(page)).time)
        .toBeGreaterThan(stopped.time + 8);
    expect((await mediaState(page)).paused).toBe(true);
    await transport(page, "Play").click();
    await advancing(page, tracks[0].id);
    await transport(page, "Next track").click();
    await expect(
        page.getByRole("link", { name: tracks[1].title, exact: true }),
    ).toBeVisible();
    await advancing(page, tracks[1].id);
});

test("pausing during a delayed track load prevents autoplay until Play", async ({
    page,
}) => {
    const held = Promise.withResolvers<void>();
    let requested = false;
    await page.route(
        "**/api/library/tracks/fixture-1/stream*",
        async (route) => {
            requested = true;
            await held.promise;
            await route.fallback();
        },
    );
    try {
        await openQueue(page);
        await transport(page, "Next track").click();
        await expect.poll(() => requested).toBe(true);
        await expect(transport(page, "Buffering...")).toBeVisible();
        // Space outside a button is the global playback shortcut.
        await page.evaluate(() => {
            if (document.activeElement instanceof HTMLElement)
                document.activeElement.blur();
        });
        await page.keyboard.press("Space");
    } finally {
        held.resolve();
    }
    await expect(transport(page, "Play")).toBeEnabled();
    // The fixture only captures a source when the browser receives play().
    expect((await mediaState(page)).path).toBe("");
    await transport(page, "Play").click();
    await advancing(page, tracks[1].id);
});

async function useQueueControls(page: Page) {
    const upNext = page.getByRole("button", { name: "Up Next", exact: true });
    await upNext.press("Space");
    const back = page.getByRole("button", { name: "Back to player" });
    await expect(back).toBeFocused();
    await page.keyboard.press("Tab");
    const focused = page.locator(":focus");
    await expect(focused).toHaveAccessibleName("Pause");
    await page.keyboard.press("Space");
    await expect.poll(async () => (await mediaState(page)).paused).toBe(true);
    await expect(back).toBeVisible();
    await expect(focused).toHaveAccessibleName("Play");
    await page.keyboard.press("Enter");
    await advancing(page, tracks[1].id);
    await back.press("Space");
    const retired = await page.evaluate(() => {
        const control = document.querySelector('[aria-label="Back to player"]');
        return !control || !!control.closest("[inert]");
    });
    expect(retired).toBe(true);
    await expect(focused).toHaveAccessibleName("Up Next");
    await page.keyboard.press("Tab");
    await expect(focused).toHaveAccessibleName("Lyrics");
    await expect(back).toHaveCount(0);
    await page.keyboard.press("q");
    await expect(back).toBeFocused();
    await back.press("Enter");
    await expect(focused).toHaveAccessibleName("Up Next");
}

test("mini-player keyboard controls operate independently of full player", async ({
    page,
}) => {
    await openQueue(page);
    await page.setViewportSize({ width: 320, height: 568 });
    const open = page.getByRole("button", { name: "Open full player" });
    const minimize = page.getByRole("button", { name: "Minimize player" });
    await expect(open).toBeVisible();
    await expect(open).toHaveAccessibleDescription("First recording Artist");
    await transport(page, "Play").press("Enter");
    await advancing(page, tracks[0].id);
    await expect(minimize).toHaveCount(0);
    await transport(page, "Pause").press("Space");
    await expect.poll(async () => (await mediaState(page)).paused).toBe(true);
    await expect(minimize).toHaveCount(0);
    await transport(page, "Next track").press("Space");
    await advancing(page, tracks[1].id);
    await expect(minimize).toHaveCount(0);
    await open.press("Space");
    await expect(minimize).toBeVisible();
    await advancing(page, tracks[1].id);
    await useQueueControls(page);
    const before = await mediaState(page);
    await minimize.press("Space");
    await page.keyboard.press("ArrowRight");
    await expect
        .poll(async () => (await mediaState(page)).time)
        .toBeGreaterThan(before.time + 8);
    await expect(open).toBeVisible();
    await expect(minimize).toHaveCount(0);
    await advancing(page, tracks[1].id);
});
