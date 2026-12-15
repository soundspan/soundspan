import { test, expect } from "@playwright/test";
import { openQueue, tracks } from "./browserFixture";
import { advancing, transport, mediaState } from "./playback";

test("native audio advances, pauses, seeks, resumes and changes tracks", async ({
    page,
}) => {
    await openQueue(page);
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
