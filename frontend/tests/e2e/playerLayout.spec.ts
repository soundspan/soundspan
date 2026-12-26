import { expect, test, type Page } from "@playwright/test";
import { silence } from "./fixtures/audio";
import { isolateBrowser } from "./fixtures/isolateBrowser";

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
                bitrate: null,
                channels: null,
                bitDepth: 24,
                sampleRate: 192000,
                lossless: true,
            };
        default:
            return [];
    }
}

function groupFixture() {
    return {
        id: "group",
        name: "Listening room",
        hostUserId: "user",
        playback: {
            queue: [],
            currentIndex: 0,
            isPlaying: false,
            positionMs: 0,
            serverTime: Date.now(),
            stateVersion: 1,
            trackId: null,
        },
        members: [
            {
                userId: "guest",
                username: "Guest",
                isHost: false,
                isConnected: false,
            },
            {
                userId: "user",
                username: "Listener",
                isHost: true,
                isConnected: true,
            },
        ],
    };
}

// Exercise real CSS and animations without a user account or a live library.
async function loadPlayer(
    page: Page,
    width: number,
    height = 850,
    options: {
        featuresReady?: Promise<void>;
        qualityReady?: Promise<void>;
        inGroup?: boolean;
    } = {},
) {
    await isolateBrowser(page);
    await page.setViewportSize({ width, height });
    await page.route("**/api/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        if (path === "/api/system/features") await options.featuresReady;
        if (path.endsWith("/audio-info")) await options.qualityReady;
        if (path === "/api/listen-together/mine" && options.inGroup) {
            return route.fulfill({ json: groupFixture() });
        }
        if (path.endsWith("/stream")) {
            return route.fulfill({ contentType: "audio/wav", body: silence });
        }
        return route.fulfill({ json: playerResponse(path) });
    });
    await page.goto("/queue");
}

function streamControls(page: Page) {
    const trigger = page.getByRole("button", { name: /Stream info.*FLAC/i });
    const panel = page.getByRole("region", { name: "Stream Info" });
    const close = page.getByRole("button", { name: "Close stream info" });
    return { trigger, panel, close };
}

async function expectStreamDetails(page: Page) {
    const { trigger, panel, close } = streamControls(page);
    await expect(panel).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(await trigger.getAttribute("aria-controls")).toBe(
        await panel.getAttribute("id"),
    );
    await expect(panel).toContainText("Local Library");
    await expect(panel).toContainText("example.mp3");
    await expect(panel).toContainText("24-bit");
    await expect(panel).toContainText("Lossless");
    await expect(
        page.getByRole("button", { name: "Play", exact: true }),
    ).toBeVisible();
}

test("stream info opens above the mini-player on a narrow screen", async ({
    page,
}) => {
    await loadPlayer(page, 320, 568);
    const { trigger, panel, close } = streamControls(page);
    await page.getByText("FLAC · 24/192kHz", { exact: true }).click();
    await expect(
        page.getByText("Stream Info", { exact: true }),
    ).toBeInViewport();
    await expectStreamDetails(page);
    await close.click();
    await expect(trigger).toBeFocused();
    await expect(panel).toBeHidden();
    await page.setViewportSize({ width: 568, height: 320 });
    await trigger.press("Enter");
    await expectStreamDetails(page);
    await expect(panel.getByText("Delivery")).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Tab");
    await expect(close).toBeHidden();
    await expect(
        page.getByRole("button", { name: "Open full player" }),
    ).toBeVisible();
});

test("desktop stream info accepts keyboard and hover without changing playback", async ({
    page,
}) => {
    await loadPlayer(page, 1025);
    const { trigger, panel } = streamControls(page);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await trigger.press("Space");
    await expectStreamDetails(page);
    await trigger.press("Enter");
    await expect(panel).toBeHidden();
    await trigger.hover();
    await expectStreamDetails(page);
    await panel.hover();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await trigger.click();
    await expectStreamDetails(page);
    await page.mouse.click(1, 1);
    await expect(panel).toBeHidden();
    await expect(
        page.getByRole("button", { name: "Open overlay player" }),
    ).toBeVisible();
});

test("stream info closes before the desktop overlay", async ({ page }) => {
    await loadPlayer(page, 1440);
    const { trigger, panel, close } = streamControls(page);
    const open = page.getByRole("button", { name: "Open overlay player" });
    const minimize = page.getByRole("button", { name: "Minimize player" });
    await open.click();
    await expect(minimize).toBeVisible();
    await trigger.press("Enter");
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(minimize).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(open).toBeVisible();
});

test("keyboard focus keeps hovered stream info open after the pointer leaves", async ({
    page,
}) => {
    await page.clock.install();
    await loadPlayer(page, 1440);
    const { trigger, panel, close } = streamControls(page);
    await trigger.focus();
    await trigger.hover();
    await expect(panel).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.mouse.move(1, 1);
    await page.clock.fastForward(300);
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
    await trigger.hover();
    await expect(panel).toBeVisible();
    await trigger.press("Space");
    await expect(panel).toBeHidden();
});

test("desktop volume opens on keyboard focus and returns to mute on Escape", async ({
    page,
}) => {
    await loadPlayer(page, 1440);
    const mute = page.getByRole("button", { name: "Mute", exact: true });
    const slider = page.getByRole("slider", { name: "Volume" });
    const visible = () =>
        slider.evaluate((element) =>
            element.checkVisibility({ checkOpacity: true }),
        );
    await mute.press("Tab");
    await expect(slider).toBeFocused();
    await expect.poll(visible).toBe(true);
    await slider.press("ArrowDown");
    await expect(slider).toHaveValue("49");
    await slider.press("Escape");
    await expect(mute).toBeFocused();
    await expect.poll(visible).toBe(false);
    await mute.press("Space");
    const unmute = page.getByRole("button", { name: "Unmute" });
    await expect(unmute).toBeFocused();
    await unmute.hover();
    await expect.poll(visible).toBe(true);
    await page.mouse.click(1, 1);
    await expect.poll(visible).toBe(false);
});

test.describe("Touch volume", () => {
    test.use({ hasTouch: true });
    test("wide touchscreens can adjust the whole volume range", async ({
        page,
    }) => {
        await loadPlayer(page, 1440);
        await page.getByRole("button", { name: "Mute", exact: true }).tap();
        const slider = page.getByRole("slider", { name: "Volume" });
        await slider.tap({ trial: true });
        const box = await slider.boundingBox();
        if (!box) throw new Error("Volume slider missing");
        await slider.tap({ position: { x: box.width / 2, y: 3 } });
        await expect(slider).toHaveValue("100");
        await slider.tap({ position: { x: box.width / 2, y: box.height - 3 } });
        await expect(slider).toHaveValue("0");
    });
});

test("group members open by keyboard and leave the tab order on dismissal", async ({
    page,
}) => {
    await loadPlayer(page, 1440, 850, { inGroup: true });
    const members = page.getByRole("button", {
        name: /Listen Together.*2 listeners/,
    });
    const link = page.getByRole("link", { name: "Go to Listen Together" });
    await expect(members).toHaveText("2");
    await expect(link).toHaveCount(0);
    await members.press("Enter");
    await expect(link).toBeInViewport();
    await expect(members).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(
        page.getByRole("button", { name: "Close group info" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(members).toBeFocused();
    await expect(link).toHaveCount(0);
    await members.hover();
    await expect(link).toBeVisible();
    await link.hover();
    await page.mouse.click(1, 1);
    await expect(link).toHaveCount(0);
});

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

// A near miss must press the button, not open the overlay through the bar behind it.
for (const width of [1025, 1440]) {
    test(`desktop player buttons accept near misses at ${width}px`, async ({
        page,
    }) => {
        await loadPlayer(page, width);
        await expect(
            page.getByRole("button", { name: "Match Vibe" }),
        ).toBeVisible();
        for (const [name, margin] of [
            ["Shuffle", 7],
            ["Skip back 15 seconds", 7],
            ["Previous track", 7],
            ["Play", 7],
            ["Next track", 7],
            ["Skip forward 15 seconds", 7],
            ["Repeat off", 7],
            ["Start Radio", 3],
            ["Match Vibe", 3],
            ["Like", 3],
            ["Track actions", 3],
            ["Mute", 3],
            ["Open overlay player", 3],
        ] as const) {
            // The queue page has its own track actions; the player bar comes last.
            const button = page
                .getByRole("button", { name, exact: true })
                .last();
            const missed = await button.evaluate((element, distance) => {
                const { left, right, top, bottom } =
                    element.getBoundingClientRect();
                const x = (left + right) / 2;
                const y = (top + bottom) / 2;
                const edges: Record<string, [number, number]> = {
                    left: [left - distance, y],
                    right: [right + distance, y],
                    top: [x, top - (distance > 3 ? distance : 1)],
                    bottom: [x, bottom + distance],
                };
                return Object.keys(edges).filter((edge) => {
                    const hit = document.elementFromPoint(...edges[edge]);
                    // The seek bar's grab zone deliberately covers the space above Play.
                    const seeks =
                        edge === "top" &&
                        element.getAttribute("aria-label") === "Play";
                    return seeks
                        ? !hit?.closest("[data-seek-zone]")
                        : !element.contains(hit);
                });
            }, margin);
            expect(missed, name).toEqual([]);
        }
    });
}

test("a hovered track action stays out of the stream badge row above it", async ({
    page,
}) => {
    await loadPlayer(page, 1080);
    const { trigger } = streamControls(page);
    await expect(trigger).toBeVisible();
    const vibe = page.getByRole("button", { name: "Match Vibe" });
    await vibe.hover();
    // Wait for the hover scale to finish: 32px grows to 35.2px.
    await expect
        .poll(async () => (await vibe.boundingBox())?.height)
        .toBeGreaterThan(35.1);
    const clear = await vibe.evaluate((element) => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        const restingTop = (top + bottom) / 2 - 16;
        // The badge row ends 4px above the resting button.
        const hit = document.elementFromPoint(
            (left + right) / 2,
            restingTop - 4.5,
        );
        return !element.contains(hit);
    });
    expect(clear).toBe(true);
});

test("only empty space in the desktop bar opens the overlay", async ({
    page,
}) => {
    await loadPlayer(page, 1440);
    const shuffle = page.getByRole("button", { name: "Shuffle", exact: true });
    const minimize = page.getByRole("button", { name: "Minimize player" });
    await expect(shuffle).toBeEnabled();
    const box = await shuffle.boundingBox();
    if (!box) throw new Error("Shuffle button missing");
    const y = box.y + box.height / 2;
    await page.mouse.click(box.x - 5, y);
    await expect(shuffle).toHaveAttribute("aria-pressed", "true");
    await expect(minimize).toHaveCount(0);
    await page.mouse.click(box.x - 12, y);
    await expect(minimize).toBeVisible();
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
        await loadPlayer(page, width, 850, { featuresReady: features.promise });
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

// Only this width range stacks the stream quality above the track actions.
test("track actions stay in place as stream quality loads at 1080px", async ({
    page,
}) => {
    const quality = Promise.withResolvers<void>();
    await loadPlayer(page, 1080, 850, { qualityReady: quality.promise });
    const radio = page.getByRole("button", { name: "Start Radio" });
    const { trigger } = streamControls(page);
    try {
        await expect(
            page.getByRole("button", { name: "Match Vibe" }),
        ).toBeVisible();
        await expect(trigger).toHaveCount(0);
        const initial = await radio.boundingBox();
        quality.resolve();
        await expect(trigger).toBeVisible();
        expect(await radio.boundingBox()).toEqual(initial);
    } finally {
        quality.resolve();
    }
});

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
