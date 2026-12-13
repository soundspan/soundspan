import { expect, test, type Page } from "@playwright/test";

const track = {
    id: "layout-track",
    title: "A track with a long title that has to fit beside the controls",
    artist: { id: "artist", name: "Artist" },
    album: { id: "album", title: "Album" },
    duration: 240,
    filePath: "example.mp3",
};

// One second of silent 8-bit mono PCM. An invalid preload clears the track.
const silence = Buffer.concat([
    Buffer.from(
        "UklGRmQfAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YUAfAAA=",
        "base64",
    ),
    Buffer.alloc(8000, 128),
]);

function playerResponse(path: string) {
    switch (path) {
        case "/api/auth/me":
            return {
                id: "user",
                username: "Listener",
                onboardingComplete: true,
            };
        case "/api/system/features":
            return { vibeEmbeddings: true };
        case "/api/playback-state":
            return {
                queue: [track],
                playbackType: "track",
                trackId: track.id,
                currentIndex: 0,
                currentTime: 0,
                updatedAt: new Date().toISOString(),
            };
        case `/api/library/tracks/${track.id}`:
            return track;
        case `/api/library/tracks/${track.id}/audio-info`:
            return {
                codec: "FLAC",
                bitDepth: 24,
                sampleRate: 192000,
                lossless: true,
            };
        default:
            return [];
    }
}

// Exercise real CSS and animations without a user account or a live library.
async function loadPlayer(page: Page, width: number, height = 850) {
    await page.setViewportSize({ width, height });
    await page.route("**/api/**", (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path.endsWith("/stream")) {
            return route.fulfill({ contentType: "audio/wav", body: silence });
        }
        return route.fulfill({ json: playerResponse(path) });
    });
    await page.goto("/queue");
}

test("desktop transport stays centered with quality and Vibe controls", async ({
    page,
}) => {
    await loadPlayer(page, 1025);
    await expect(
        page.getByText("FLAC · 24/192kHz", { exact: true }),
    ).toBeVisible();
    await expect(
        page.getByRole("button", { name: "Match Vibe" }),
    ).toBeInViewport();
    const controls = page.getByRole("group", { name: "Playback controls" });
    const offset = await controls.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return Math.abs(box.left + box.width / 2 - innerWidth / 2);
    });
    expect(offset).toBeLessThanOrEqual(1);
});

for (const width of [390, 1440]) {
    test(`overlay stays onscreen while opening at ${width}px`, async ({
        page,
    }) => {
        await loadPlayer(page, width);
        const open = page.getByRole("button", {
            name: /Open (full|overlay) player/,
        });
        await expect(open).toBeEnabled();
        await expect(page.getByText(track.title).first()).toBeVisible();
        const top = await open.evaluate(async (button) => {
            if (!(button instanceof HTMLElement))
                throw new Error("Missing player button");
            button.click();
            for (let frame = 0; frame < 30; frame++) {
                await new Promise(requestAnimationFrame);
                const close = document.querySelector(
                    '[aria-label="Minimize player"]',
                );
                if (close) return close.getBoundingClientRect().top;
            }
            throw new Error("Overlay controls did not mount");
        });
        expect(top).toBeGreaterThanOrEqual(0);
        expect(top).toBeLessThan(100);
        await page.getByRole("button", { name: "Minimize player" }).click();
        await expect(open).toBeInViewport();
    });
}

for (const [width, height] of [
    [320, 568],
    [568, 320],
    [844, 390],
]) {
    test(`overlay controls clear the tabs at ${width}×${height}`, async ({
        page,
    }) => {
        await loadPlayer(page, width, height);
        const open = page.getByRole("button", { name: "Open full player" });
        await open.click({ position: { x: 12, y: 12 } });
        await expect(open).toHaveCount(0);
        await expect(
            page.getByRole("button", { name: "Up Next", exact: true }),
        ).toBeVisible();
        for (const name of [
            "Shuffle",
            "Skip back 15 seconds",
            "Previous",
            "Play",
            "Next",
            "Skip forward 15 seconds",
            "Repeat",
        ]) {
            const button = page.getByRole("button", { name, exact: true });
            // A short screen can leave the center visible but cover the bottom of Play.
            const reachable = await button.evaluate((element) => {
                const { left, width, top, height, bottom } =
                    element.getBoundingClientRect();
                const x = left + width / 2;
                return (
                    element.contains(
                        document.elementFromPoint(x, top + height / 2),
                    ) &&
                    element.contains(document.elementFromPoint(x, bottom - 2))
                );
            });
            expect(reachable, name).toBe(true);
        }
    });
}
