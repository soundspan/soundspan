import { test, expect } from "@playwright/test";
import { openQueue, tracks } from "./browserFixture";
import { advancing, transport } from "./playback";

test("an unavailable source gives way to the next playable queue entry within the retry limit", async ({
    page,
}) => {
    let failed = 0;
    const unavailable = {
        ...tracks[0],
        id: "yt:unavailable",
        streamSource: "youtube" as const,
        youtubeVideoId: "unavailable",
        title: "Missing recording",
        filePath: "missing.wav",
    };
    await page.route(
        "**/api/ytmusic/{stream,stream-public}/unavailable*",
        async (route) => {
            failed++;
            await route.fulfill({
                status: 404,
                json: { error: "Track not available" },
            });
        },
    );
    await openQueue(page, [tracks[0], unavailable, tracks[1]]);
    await transport(page, "Play").click();
    await advancing(page, tracks[0].id);
    await transport(page, "Next track").click();
    await expect(
        page
            .getByText(/Couldn't stream "Missing recording" from YouTube Music/)
            .first(),
    ).toBeVisible();
    await advancing(page, tracks[1].id);
    expect(failed).toBeGreaterThan(0);
    expect(failed).toBeLessThanOrEqual(3);
});
