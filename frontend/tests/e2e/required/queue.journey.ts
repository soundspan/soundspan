import { test, expect } from "@playwright/test";
import { login, logout, openQueue, tracks } from "./browserFixture";
import { advancing, transport, mediaState } from "./playback";

test("restores a saved queue and seek position only for its owner", async ({
    page,
}) => {
    const api = await openQueue(page);
    await transport(page, "Next track").click();
    await advancing(page, tracks[1].id);
    await page.getByRole("slider", { name: "Seek" }).press("PageUp");
    await expect
        .poll(async () => (await mediaState(page)).time)
        .toBeGreaterThan(9);
    await transport(page, "Pause").click();
    await expect.poll(() => api.savedPosition(tracks[1].id)).toBeGreaterThan(9);
    const saved = api.savedPosition(tracks[1].id);
    expect(api.savedQueue()).toEqual({
        ids: tracks.map((track) => track.id),
        index: 1,
    });
    await page.reload();
    await expect(
        page.getByText("2 items in queue", { exact: true }),
    ).toBeVisible();
    await expect(
        page.getByText("Previously Played (1)", { exact: true }),
    ).toBeVisible();
    await expect(
        page.getByRole("heading", { name: tracks[0].title, exact: true }),
    ).toBeVisible();
    await expect(
        page.getByRole("link", { name: tracks[1].title, exact: true }),
    ).toBeVisible();
    await transport(page, "Play").click();
    await advancing(page, tracks[1].id);
    expect(Math.abs((await mediaState(page)).time - saved)).toBeLessThan(2);
    await logout(page);
    await login(page, api, "second");
    const reads = api.secondPlaybackReads;
    await page.goto("/queue");
    await expect.poll(() => api.secondPlaybackReads).toBeGreaterThan(reads);
    await expect(page.getByText("No tracks in queue")).toBeVisible();
    await expect(page.getByText(tracks[1].title, { exact: true })).toHaveCount(
        0,
    );
    expect(api.crossAccountWrites).toBe(0);
});
