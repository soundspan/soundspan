import { test, expect } from "@playwright/test";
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
});
