import { test, expect, type Page } from "@playwright/test";
import type { PlaylistImportPreviewResponse } from "../../../lib/api";
import { fixtureApi, login, tracks } from "./browserFixture";

const content = "#EXTM3U\nfixture-1.wav\nfixture-0.wav\n";
const preview: PlaylistImportPreviewResponse = {
    playlistName: "Fixture",
    resolved: [tracks[1], tracks[0]].map((track, index) => ({
        index,
        title: track.title,
        artist: track.artist.name,
        trackId: track.id,
        source: "local",
        confidence: 100,
    })),
    summary: { total: 2, local: 2, tidal: 0, youtube: 0, unresolved: 0 },
};

async function importRoutes(page: Page) {
    const attempts: unknown[] = [];
    await page.route("**/api/import/m3u/preview", async (route) => {
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({
            name: "Fixture",
            content,
        });
        await route.fulfill({ json: preview });
    });
    await page.route("**/api/import/execute", async (route) => {
        expect(route.request().method()).toBe("POST");
        attempts.push(route.request().postDataJSON());
        if (attempts.length === 1)
            return route.fulfill({
                status: 409,
                json: { error: "Import blocked" },
            });
        await route.fulfill({
            json: { playlistId: "fixture", summary: preview.summary },
        });
    });
    return attempts;
}

test("M3U import keeps file order and retries a failed submission", async ({
    page,
}) => {
    const api = await fixtureApi(page);
    const attempts = await importRoutes(page);
    await login(page, api);
    await page.goto("/import");
    await page.getByText("M3U File", { exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
        name: "Fixture.m3u",
        mimeType: "audio/x-mpegurl",
        buffer: Buffer.from(content),
    });
    await page.getByRole("button", { name: "Preview Import" }).click();
    await expect(page.getByText(/^(First|Second) recording$/)).toHaveText([
        tracks[1].title,
        tracks[0].title,
    ]);
    const create = page.getByRole("button", {
        name: "Create Playlist (2 tracks)",
    });
    await create.click();
    await expect(
        page.getByText("Import blocked", { exact: true }),
    ).toBeVisible();
    await expect(create).toBeEnabled();
    expect(attempts).toHaveLength(1);
    await create.click();
    await expect(
        page.getByRole("heading", { name: "Import Complete" }),
    ).toBeVisible();
    await expect(
        page.getByText("Added 2 tracks to your new playlist"),
    ).toBeVisible();
    const ordered = { previewData: preview, name: "Fixture" };
    expect(attempts).toEqual([ordered, ordered]);
});
