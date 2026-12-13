import { expect, test, type Page } from "@playwright/test";

// Route every fixture request through Playwright, including after reload.
test.use({ serviceWorkers: "block" });

const track = {
    id: "layout-track",
    title: "A track with a long title that has to fit beside the controls",
    artist: { id: "artist", name: "Artist" },
    album: { id: "album", title: "Album" },
    duration: 30,
    filePath: "example.mp3",
};

// Thirty seconds of silent 8-bit mono PCM. An invalid preload clears the track.
const silence = Buffer.concat([
    Buffer.from(
        "UklGRqSpAwBXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YYCpAwA=",
        "base64",
    ),
    Buffer.alloc(30 * 8000, 128),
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
async function loadPlayer(
    page: Page,
    width: number,
    height = 850,
    featuresReady?: Promise<void>,
) {
    await page.setViewportSize({ width, height });
    await page.route("**/api/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/system/features") await featuresReady;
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

for (const width of [390, 1080, 1440]) {
    test(`track actions stay in place as features load at ${width}px`, async ({
        page,
    }) => {
        const features = Promise.withResolvers<void>();
        await loadPlayer(page, width, 850, features.promise);
        const radio = page.getByRole("button", { name: "Start Radio" });
        const vibe = page.getByRole("button", { name: "Match Vibe" });
        try {
            if (width === 390) {
                const open = page.getByRole("button", {
                    name: "Open full player",
                });
                await open.click({ position: { x: 12, y: 12 } });
                await expect(open).toHaveCount(0);
            }
            await expect(radio).toBeVisible();
            await expect(vibe).toHaveCount(0);
            const initial = await radio.boundingBox();
            features.resolve();
            await expect(vibe).toBeVisible();
            expect(await radio.boundingBox()).toEqual(initial);
        } finally {
            features.resolve();
        }
    });
}

async function expectSteadyPlayback(page: Page) {
    const pause = page.getByRole("button", { name: "Pause", exact: true });
    await expect(pause).toBeInViewport();
    const steady = await pause.evaluate(async (button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const cx = x + width / 2;
        const cy = y + height / 2;
        for (let frame = 0; frame < 60; frame++) {
            await new Promise(requestAnimationFrame);
            const box = button.getBoundingClientRect();
            if (
                !button.contains(document.elementFromPoint(cx, cy)) ||
                !button.checkVisibility({ opacityProperty: true }) ||
                Math.abs(box.x + box.width / 2 - cx) > 1 ||
                Math.abs(box.y + box.height / 2 - cy) > 1
            )
                return false;
        }
        return true;
    });
    expect(steady).toBe(true);
}

for (const width of [390, 1080]) {
    test(`restored player stays usable through playback and overlay at ${width}px`, async ({
        page,
    }) => {
        const errors: string[] = [];
        const recordError = (error: Error) => errors.push(error.message);
        page.on("pageerror", recordError);
        await loadPlayer(page, width);
        const play = page.getByRole("button", { name: "Play", exact: true });
        const open = page.getByRole("button", {
            name: /Open (full|overlay) player/,
        });
        await expect(open).toBeEnabled();
        await expect(page.getByText(track.title).first()).toBeVisible();
        expect(errors).toEqual([]);
        // WebKit reports canceled prefetches from the outgoing document as
        // page errors. Resume error checks when the new document commits.
        page.off("pageerror", recordError);
        await page.reload({ waitUntil: "commit" });
        page.on("pageerror", recordError);
        await expect(open).toBeEnabled();
        await play.click();
        await page.mouse.move(1, 1);
        await expectSteadyPlayback(page);
        await open.click({ position: { x: 12, y: 12 } });
        await expect(open).toHaveCount(0);
        const close = page.getByRole("button", { name: "Minimize player" });
        await expect(close).toBeInViewport();
        await expectSteadyPlayback(page);
        await close.click();
        await expect(close).toHaveCount(0);
        await expectSteadyPlayback(page);
        await page.getByRole("button", { name: "Pause", exact: true }).click();
        await expect(play).toBeEnabled();
        expect(errors).toEqual([]);
    });
}
