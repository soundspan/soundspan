import {
    test,
    expect,
    type Browser,
    type Page,
    type Route,
} from "@playwright/test";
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
    /** Only a playing save makes a device eligible. A pause keeps what it had. */
    private readonly played = new Set<string>();

    constructor(private readonly initial: Saved) {}

    read(device: string) {
        return this.rows.get(device);
    }

    devices() {
        return [...this.rows.keys()];
    }

    private continueFor(device: string) {
        const other = this.devices().find(
            (id) => id !== device && this.played.has(id),
        );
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
        if (request.method() === "POST") {
            const saved: Saved = request.postDataJSON();
            this.rows.set(device, saved);
            if (saved.isPlaying) this.played.add(device);
        }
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

async function openPhone(browser: Browser, states: DeviceStates, api: Api) {
    const context = await browser.newContext();
    const phone = await context.newPage();
    await openDevice(phone, states, false, api);
    // The sign-in fixture looks for the desktop user menu.
    await phone.setViewportSize({ width: 390, height: 844 });
    await expect(phone.getByText("No tracks in queue")).toBeVisible();
    return {
        context,
        phone,
        dialog: phone.getByRole("dialog", { name: label }),
    };
}

/** Play the repeated track until the player saves that it is playing, then pause it. */
async function playAndPause(desktop: Page, states: DeviceStates, id: string) {
    await transport(desktop, "Next track").click();
    await advancing(desktop, first.id);
    await expect
        .poll(() => states.read(id), { timeout: 20_000 })
        .toMatchObject({ isPlaying: true, currentIndex: 2 });
    await transport(desktop, "Pause").click();
    await expect.poll(() => states.read(id)?.isPlaying).toBe(false);
    const paused = structuredClone(states.read(id));
    expect(paused?.currentTime).toBeGreaterThan(9);
    return paused;
}

test("a second device continues the paused occurrence without changing the first", async ({
    page: desktop,
    browser,
}) => {
    // The player saves playback every 15 seconds of the native clock.
    test.setTimeout(60_000);
    const states = new DeviceStates({
        queue,
        trackId: second.id,
        currentIndex: 1,
        currentTime: 0,
    });
    const api = await openDevice(desktop, states, true);
    await expect.poll(() => states.devices().length).toBe(1);
    const [desktopId] = states.devices();
    expect(states.read(desktopId)?.isPlaying).toBe(false);

    const { context, phone, dialog } = await openPhone(browser, states, api);
    try {
        const open = phone.getByRole("button", { name: label });
        await open.click();
        await expect(dialog.getByText(/No recent music queue/)).toBeVisible();
        await dialog.getByRole("button", { name: "Cancel" }).click();

        const paused = await playAndPause(desktop, states, desktopId);
        await open.click();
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
