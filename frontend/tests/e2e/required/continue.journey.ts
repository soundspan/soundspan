import { test, expect, type Page, type Route } from "@playwright/test";
import { fixtureApi, login, tracks } from "./browserFixture";
import { advancing, mediaState, observePlayer, transport } from "./playback";

type Saved = {
    trackId?: string;
    currentTime?: number;
    isPlaying?: boolean;
    currentIndex?: number;
    queue?: { id: string }[];
};

const [first, second] = tracks;
const queue = [first, second, first, second];
const label = "Continue from another device";

/** Playback state keyed by device, shared by every browser context in the journey. */
class DeviceStates {
    private readonly rows = new Map<string, Saved>();

    constructor(private readonly initial: Saved) {}

    read(device: string) {
        return this.rows.get(device);
    }

    devices() {
        return [...this.rows.keys()];
    }

    private continueFor(device: string) {
        const other = this.devices().find((id) => id !== device);
        const saved = other ? this.rows.get(other) : undefined;
        if (!saved?.queue) return { status: "none" };
        return {
            status: "available",
            snapshot: {
                lastPlayedAt: new Date().toISOString(),
                currentIndex: saved.currentIndex,
                currentTime: saved.currentTime,
                isShuffle: false,
                shuffleOrder: null,
                items: saved.queue.map(({ id }) => ({
                    availability: "available",
                    track: tracks.find((track) => track.id === id),
                })),
            },
        };
    }

    respond(route: Route, startsWithQueue: boolean) {
        const request = route.request();
        const device = request.headers()["x-playback-device-id"];
        if (new URL(request.url()).pathname.endsWith("/continue"))
            return route.fulfill({ json: this.continueFor(device) });
        if (request.method() === "POST")
            this.rows.set(device, request.postDataJSON());
        if (request.method() !== "GET")
            return route.fulfill({ json: { ok: true } });
        const saved =
            this.rows.get(device) ?? (startsWithQueue ? this.initial : null);
        return route.fulfill({
            contentType: "application/json",
            body: JSON.stringify(
                saved && {
                    playbackType: "track",
                    ...saved,
                    updatedAt: new Date().toISOString(),
                },
            ),
        });
    }
}

type Api = Awaited<ReturnType<typeof fixtureApi>>;

async function openDevice(
    page: Page,
    states: DeviceStates,
    startsWithQueue: boolean,
    shared?: Api,
) {
    const api = await fixtureApi(page, shared);
    await page.route("**/api/playback-state**", (route) =>
        states.respond(route, startsWithQueue),
    );
    await observePlayer(page);
    await login(page, api);
    await page.goto("/queue");
    return api;
}

test("a second device continues the paused occurrence without changing the first", async ({
    page: desktop,
    browser,
}) => {
    const states = new DeviceStates({
        queue,
        trackId: second.id,
        currentIndex: 1,
        currentTime: 0,
    });
    const api = await openDevice(desktop, states, true);
    await transport(desktop, "Next track").click();
    await advancing(desktop, first.id);
    await desktop.getByRole("slider", { name: "Seek" }).press("PageUp");
    await expect
        .poll(async () => (await mediaState(desktop)).time)
        .toBeGreaterThan(9);
    await transport(desktop, "Pause").click();
    const [desktopId] = states.devices();
    await expect.poll(() => states.read(desktopId)?.isPlaying).toBe(false);
    expect(states.read(desktopId)?.currentTime).toBeGreaterThan(9);
    const paused = structuredClone(states.read(desktopId));

    const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
    });
    try {
        const phone = await context.newPage();
        await openDevice(phone, states, false, api);
        await expect(phone.getByText("No tracks in queue")).toBeVisible();
        await phone.getByRole("button", { name: label }).click();
        const dialog = phone.getByRole("dialog", { name: label });
        await expect(dialog.getByText(first.title)).toBeVisible();
        await dialog.getByRole("button", { name: "Continue here" }).click();
        await advancing(phone, first.id);
        const { time } = await mediaState(phone);
        expect(Math.abs(time - (paused?.currentTime ?? 0))).toBeLessThan(3);
        await expect(
            phone.getByText("Previously Played (2)", { exact: true }),
        ).toBeVisible();
        await transport(phone, "Pause").click();
        await expect.poll(() => states.devices().length).toBe(2);
        const phoneId = states.devices().find((id) => id !== desktopId) ?? "";
        await expect
            .poll(() => states.read(phoneId))
            .toMatchObject({
                currentIndex: 2,
                queue: queue.map(({ id }) => ({ id })),
            });
        expect(states.read(desktopId)).toEqual(paused);
        expect((await mediaState(desktop)).paused).toBe(true);
    } finally {
        await context.close();
    }
});
