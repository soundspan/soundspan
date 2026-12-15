import { test, expect, type Page } from "@playwright/test";
import { fixtureApi } from "./browserFixture";
import { submitLogin } from "../fixtures/login";

const comedy = "/podcasts/genre/1303";
const listing = "**/api/podcasts/discover/genre/1303?*";

function show(id: number) {
    return {
        id: String(id),
        itunesId: id,
        title: "Show " + id,
        author: "Local host",
        coverUrl: id === 1 ? "/assets/icons/icon-192.webp" : "",
    };
}

function card(page: Page, id: number) {
    return page.getByRole("link", {
        name: "Show " + id + " Local host",
        exact: true,
    });
}

async function openGenre(page: Page) {
    const api = await fixtureApi(page);
    await submitLogin(page, "listener", api.password);
    await page.goto(comedy);
    await expect(
        page.getByRole("heading", { name: "Comedy", exact: true }),
    ).toBeVisible();
    await expect(
        page.getByText("Show 1", { exact: true }).first(),
    ).toBeVisible();
}

async function preview(page: Page) {
    const counts = { writes: 0, previews: 0 };
    await page.route("**/api/podcasts/subscribe", (route) => {
        counts.writes++;
        return route.fulfill({ status: 409 });
    });
    await page.route("**/api/podcasts/2", (route) =>
        route.fulfill({ status: 404, json: { error: "Not subscribed" } }),
    );
    await page.route("**/api/podcasts/preview/2", (route) => {
        counts.previews++;
        return route.fulfill({
            json: {
                ...show(2),
                isSubscribed: false,
                feedUrl: "https://fixture.test/feed",
                description: "Preview",
                episodeCount: 0,
                previewEpisodes: [],
                genres: [],
            },
        });
    });
    return counts;
}

test("keyboard navigation opens the focused podcast without a subscription", async ({
    page,
}) => {
    const counts = await preview(page);
    await page.route(listing, (route) =>
        route.fulfill({ json: [show(1), show(2)] }),
    );
    await openGenre(page);
    const back = page.getByRole("link", { name: "Back to Podcasts" });
    await expect(back).toHaveAttribute("href", "/podcasts");
    await back.focus();
    await page.keyboard.press("Tab");
    await expect(card(page, 1)).toBeFocused();
    await expect(card(page, 1)).toHaveCSS("outline-style", "solid");
    await expect(card(page, 1)).toHaveAttribute("href", "/podcasts/1");
    await page.keyboard.press("Tab");
    await expect(card(page, 2)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/podcasts\/2$/);
    await expect(
        page.getByRole("heading", { name: "Show 2", exact: true }),
    ).toBeVisible();
    await expect(
        page.getByRole("button", { name: "Subscribe", exact: true }).first(),
    ).toBeEnabled();
    expect(counts).toEqual({ writes: 0, previews: 1 });
});

async function pinchOut(page: Page) {
    const session = await page.context().newCDPSession(page);
    const points = (distance: number) => [
        { x: 160, y: 260 - distance, id: 0 },
        { x: 160, y: 260 + distance, id: 1 },
    ];
    try {
        await session.send("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: points(25),
        });
        for (let step = 1; step <= 12; step++) {
            await session.send("Input.dispatchTouchEvent", {
                type: "touchMove",
                touchPoints: points(25 + step * 8),
            });
            await page.evaluate(
                () =>
                    new Promise<void>((resolve) =>
                        requestAnimationFrame(() => resolve()),
                    ),
            );
        }
        await session.send("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
        });
    } finally {
        await session.detach();
    }
}

test.describe("mobile", () => {
    test.use({
        isMobile: true,
        hasTouch: true,
        viewport: { width: 320, height: 568 },
    });
    test("mobile pages allow zoom and keep genre links within the viewport", async ({
        page,
    }) => {
        await page.route(listing, (route) =>
            route.fulfill({ json: [show(1), show(2)] }),
        );
        await openGenre(page);
        const viewport = page.locator('meta[name="viewport"]');
        await expect(viewport).toHaveAttribute("content", /width=device-width/);
        await expect(viewport).not.toHaveAttribute(
            "content",
            /maximum-scale|user-scalable/i,
        );
        await expect(page.getByText("Show 1", { exact: true })).toHaveCount(1);
        const rect = await card(page, 2).boundingBox();
        expect(rect).not.toBeNull();
        expect(rect!.x + rect!.width).toBeLessThanOrEqual(320);
        await pinchOut(page);
        await expect
            .poll(() => page.evaluate(() => window.visualViewport?.scale))
            .toBeGreaterThanOrEqual(2);
    });
});

test("genre pagination preserves focus across a failed page and retry", async ({
    page,
}) => {
    const offsets: number[] = [];
    await page.route(listing, (route) => {
        const url = new URL(route.request().url());
        const offset = Number(url.searchParams.get("offset"));
        offsets.push(offset);
        if (offset === 0)
            return route.fulfill({
                json: Array.from({ length: 20 }, (_, index) => show(index + 1)),
            });
        if (offsets.length === 2)
            return route.fulfill({
                status: 400,
                json: { error: "Unavailable" },
            });
        return route.fulfill({ json: [show(20), show(21)] });
    });
    await openGenre(page);
    const last = card(page, 20);
    await last.focus();
    await last.scrollIntoViewIfNeeded();
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeVisible();
    await expect(last).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(card(page, 21)).toBeVisible();
    await expect(card(page, 20)).toHaveCount(1);
    await expect(last).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(card(page, 21)).toBeFocused();
    await expect(page.getByText("No more podcasts to load")).toBeVisible();
    expect(offsets).toEqual([0, 20, 20]);
});
