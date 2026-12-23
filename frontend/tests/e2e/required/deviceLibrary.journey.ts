import {
    expect,
    test as base,
    type BrowserContext,
    type Page,
} from "@playwright/test";
import { submitLogin } from "../fixtures/login";
import { logout, userMenu } from "./browserFixture";
import {
    album,
    albumTracks,
    DeviceServer,
    partsPerTrack,
} from "./deviceServer";
import { mediaState, observePlayer, transport } from "./playback";

interface Fixtures {
    server: DeviceServer;
    /** Stream requests of every page and worker, also those that failed. */
    streamRequests: string[];
}

const test = base.extend<Fixtures>({
    server: async ({}, provide) => {
        const server = new DeviceServer();
        await server.start();
        await provide(server);
        await server.stop();
    },
    baseURL: async ({ server }, provide) => provide(server.url),
    streamRequests: async ({ context }, provide) => {
        const requests: string[] = [];
        // The browser reports a request before it knows that the server is
        // gone, so an attempt counts even when nothing can receive it.
        context.on("request", (request) => {
            const { pathname } = new URL(request.url());
            if (pathname.endsWith("/stream")) requests.push(pathname);
        });
        await provide(requests);
    },
});
test.use({ serviceWorkers: "allow" });

const [opening, middle, closing] = albumTracks;
const DEVICE_PAGE = "/on-this-device";
const saved = (page: Page) => page.getByRole("region", { name: "Saved music" });
const saving = (page: Page) =>
    page.getByRole("region", { name: "Saving", exact: true });
const playTrack = (page: Page, title: string) =>
    saved(page).getByRole("button", { name: `Play ${title}`, exact: true });

async function signIn(page: Page, server: DeviceServer): Promise<void> {
    await submitLogin(page, "listener", server.password);
    await expect(userMenu(page)).toBeVisible();
}

async function openSaveButton(page: Page): Promise<void> {
    await page.goto(`/album/${album.id}`);
    await page
        .getByRole("button", { name: "Save to this device", exact: true })
        .first()
        .click();
}

async function startSaving(page: Page): Promise<void> {
    await openSaveButton(page);
    // The message appears after the queue is stored, so the page may close.
    await expect(page.getByText(/^Saving 3 tracks/)).toBeVisible();
}

async function saveAlbum(page: Page): Promise<void> {
    await startSaving(page);
    await expect(
        page.getByRole("link", { name: "On this device", exact: true }).first(),
    ).toBeVisible();
    await offlinePageIsStored(page);
}

/** The worker stores the page in the background after the first save. */
async function offlinePageIsStored(page: Page): Promise<void> {
    await expect.poll(() => hasOfflinePage(page)).toBe(true);
}

const hasOfflinePage = (page: Page) =>
    page.evaluate(() => caches.has("soundspan-device-shell-index"));

/** Covers arrive after the music, once the worker said that it is safe. */
const countStoredCovers = (page: Page) =>
    page.evaluate(
        () =>
            new Promise<number>((resolve, reject) => {
                const opening = indexedDB.open("soundspan-device-library");
                opening.onerror = () => reject(opening.error);
                opening.onsuccess = () => {
                    const count = opening.result
                        .transaction("artwork")
                        .objectStore("artwork")
                        .count();
                    count.onerror = () => reject(count.error);
                    count.onsuccess = () => {
                        opening.result.close();
                        resolve(count.result);
                    };
                };
            }),
    );

/** Opens the app in a fresh page of the same browser profile. */
async function relaunch(context: BrowserContext, page: Page): Promise<Page> {
    await page.close();
    const next = await context.newPage();
    await observePlayer(next);
    await next.goto("/");
    return next;
}

/** Requires that a saved copy moves the native media clock. */
async function playsFromDevice(page: Page, from = 0): Promise<void> {
    const read = async () => {
        const src = await page.evaluate(
            () =>
                (window as Window & { fixturePlayer?: HTMLMediaElement })
                    .fixturePlayer?.currentSrc ?? "",
        );
        const { time, paused } = await mediaState(page);
        return { isCopy: src.startsWith("blob:"), time, paused };
    };
    await expect.poll(read).toMatchObject({ isCopy: true, paused: false });
    const start = Math.max(from, (await read()).time);
    await expect
        .poll(async () => (await read()).time)
        .toBeGreaterThan(start + 0.3);
}

/** Proves that the observer sees a stream request that cannot succeed. */
async function reportsFailedStream(
    page: Page,
    streamRequests: string[],
): Promise<void> {
    const path = "/api/library/tracks/control/stream";
    await page.evaluate((src) => {
        new Audio(src).load();
    }, path);
    await expect.poll(() => streamRequests).toEqual([path]);
}

const currentTitle = (page: Page, title: string) =>
    expect(
        page.getByRole("link", { name: title, exact: true }).first(),
    ).toBeVisible();

test("a saved album plays, seeks and advances after a cold start without a server", async ({
    page,
    context,
    server,
    streamRequests,
}) => {
    await signIn(page, server);
    await saveAlbum(page);
    expect(server.parts).toHaveLength(albumTracks.length * partsPerTrack);
    await expect.poll(() => countStoredCovers(page)).toBe(1);
    await server.stop();
    const offline = await relaunch(context, page);
    await expect(offline).toHaveURL(new RegExp(`${DEVICE_PAGE}$`));
    await expect(offline.getByRole("status")).toContainText(
        "server cannot be reached",
    );
    await expect(saved(offline).locator('img[src^="blob:"]')).toHaveCount(1);
    await playTrack(offline, opening.title).click();
    await playsFromDevice(offline);
    await offline.getByRole("slider", { name: "Seek" }).press("PageUp");
    await playsFromDevice(offline, 8);
    await transport(offline, "Next track").click();
    await currentTitle(offline, middle.title);
    await playsFromDevice(offline);
    await offline.getByRole("slider", { name: "Seek" }).press("PageUp");
    await playsFromDevice(offline, 8);
    await transport(offline, "Pause").click();
    const { time } = await mediaState(offline);

    const restored = await relaunch(context, offline);
    await currentTitle(restored, middle.title);
    await transport(restored, "Play").click();
    await playsFromDevice(restored, time - 2);
    await transport(restored, "Next track").click();
    await currentTitle(restored, closing.title);
    await playsFromDevice(restored);
    expect(streamRequests).toEqual([]);
    await reportsFailedStream(restored, streamRequests);
});

test("reconnecting twice delivers each offline play once", async ({
    page,
    context,
    server,
    streamRequests,
}) => {
    await signIn(page, server);
    await saveAlbum(page);
    await server.stop();
    const offline = await relaunch(context, page);
    // Two seconds of audio count as a started play.
    await playTrack(offline, opening.title).click();
    await playsFromDevice(offline, 2);
    await transport(offline, "Next track").click();
    await currentTitle(offline, middle.title);
    await playsFromDevice(offline, 2);
    await transport(offline, "Pause").click();

    for (let round = 0; round < 2; round += 1) {
        await server.start();
        await offline.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect(userMenu(offline)).toBeVisible();
        await expect.poll(() => server.plays.length).toBe(2);
        await server.stop();
        await offline.reload();
        await expect(offline.getByRole("status")).toContainText(
            "server cannot be reached",
        );
    }
    expect(server.plays.map((play) => play.trackId)).toEqual([
        opening.id,
        middle.id,
    ]);
    expect(new Set(server.plays.map((play) => play.playId)).size).toBe(2);
    expect(server.plays.every((play) => play.playedAt)).toBe(true);
    expect(streamRequests).toEqual([]);
});

test("sign-out keeps saved music locked or removes it", async ({
    page,
    server,
}) => {
    await signIn(page, server);
    await saveAlbum(page);
    await userMenu(page).click();
    await page.getByRole("button", { name: "Log out" }).click();
    await page
        .getByRole("button", { name: "Keep for my next sign-in" })
        .click();
    await expect(page).toHaveURL(/\/login/);

    await server.stop();
    await page.goto("/");
    await expect(
        page.getByText("soundspan cannot reach its server"),
    ).toBeVisible();
    await expect(saved(page)).toHaveCount(0);

    await server.start();
    await submitLogin(page, "second", server.password);
    await page.goto(DEVICE_PAGE);
    await expect(page.getByText("No music on this device")).toBeVisible();
    await logout(page);

    await signIn(page, server);
    await page.goto(DEVICE_PAGE);
    await expect(playTrack(page, opening.title)).toBeVisible();
    await userMenu(page).click();
    await page.getByRole("button", { name: "Log out" }).click();
    await page.getByRole("button", { name: "Remove from this device" }).click();
    await expect(page).toHaveURL(/\/login/);
    // No account has saved music, so the offline page goes too.
    await expect.poll(() => hasOfflinePage(page)).toBe(false);
    await signIn(page, server);
    await page.goto(DEVICE_PAGE);
    await expect(page.getByText("No music on this device")).toBeVisible();
});

/** Deletes one part, as a browser can do when it runs low on space. */
async function evictPart(page: Page, trackId: string): Promise<void> {
    await page.evaluate(async (id) => {
        const result = <T>(request: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        const database = await result(
            indexedDB.open("soundspan-device-library"),
        );
        const transaction = database.transaction(
            ["files", "parts"],
            "readwrite",
        );
        const files = await result(transaction.objectStore("files").getAll());
        const { fileId } = files.find((file) => file.trackId === id);
        await result(transaction.objectStore("parts").delete([fileId, 1]));
        database.close();
    }, trackId);
}

test("an evicted file is marked and skipped, and a full queue keeps playing", async ({
    page,
    context,
    server,
}) => {
    await signIn(page, server);
    await saveAlbum(page);
    await page.goto(DEVICE_PAGE);
    await playTrack(page, opening.title).click();
    await transport(page, "Pause").click();
    await evictPart(page, middle.id);
    await server.stop();
    const offline = await relaunch(context, page);
    await expect(
        saved(offline).getByText("Missing: the browser deleted this file"),
    ).toHaveCount(1);
    await expect(playTrack(offline, middle.title)).toBeDisabled();
    await transport(offline, "Play").click();
    await playsFromDevice(offline);
    await transport(offline, "Next track").click();
    await expect(
        offline.getByText(`"${middle.title}" is not on this device. Skipped.`),
    ).toBeVisible();
    await currentTitle(offline, closing.title);
    await playsFromDevice(offline);
});

/** Counts the rows of the real database. */
const countRows = (page: Page) =>
    page.evaluate(async () => {
        const result = <T>(request: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
        const database = await result(
            indexedDB.open("soundspan-device-library"),
        );
        const names = ["files", "transfers", "parts"] as const;
        const transaction = database.transaction(names);
        const [files, transfers, parts] = await Promise.all(
            names.map((name) => result(transaction.objectStore(name).count())),
        );
        database.close();
        return { files, transfers, parts };
    });

/** Saves an evicted track again, up to a part that the server refuses. */
async function failToSaveAgain(
    page: Page,
    server: DeviceServer,
): Promise<void> {
    await evictPart(page, middle.id);
    await page.reload();
    server.failingPart = `${middle.id}/2`;
    await saved(page)
        .getByRole("button", { name: `Save ${middle.title} again` })
        .click();
    await expect(saving(page).getByText(/Failed: the server/)).toBeVisible();
    server.failingPart = null;
}

test("an interrupted save is never playable and continues where it stopped", async ({
    page,
    server,
}) => {
    await signIn(page, server);
    server.failingPart = `${opening.id}/2`;
    await startSaving(page);
    await page.goto(DEVICE_PAGE);
    await expect(saving(page).getByText(/Failed: the server/)).toBeVisible();
    await expect(playTrack(page, closing.title)).toBeVisible();
    await expect(playTrack(page, opening.title)).toHaveCount(0);

    server.failingPart = null;
    server.parts.length = 0;
    await page.reload();
    await saving(page)
        .getByRole("button", { name: `Retry ${opening.title}` })
        .click();
    await expect(playTrack(page, opening.title)).toBeVisible();
    await expect(saving(page)).toHaveCount(0);
    expect(server.parts).toEqual([`${opening.id}/2`, `${opening.id}/3`]);

    // A song that is saved again replaces its copy, and leaves nothing behind.
    const complete = await countRows(page);
    await failToSaveAgain(page, server);
    await saving(page)
        .getByRole("button", { name: `Retry ${middle.title}` })
        .click();
    await expect(saving(page)).toHaveCount(0);
    expect(await countRows(page)).toEqual(complete);

    // Removing the album ends the unfinished save of one of its songs too.
    await failToSaveAgain(page, server);
    await saved(page)
        .getByRole("button", { name: /^Remove album/ })
        .click();
    await page.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(page.getByText("No music on this device")).toBeVisible();
    await expect(saving(page)).toHaveCount(0);
    expect(await countRows(page)).toEqual({ files: 0, transfers: 0, parts: 0 });
});

test("a full device stops the save and keeps finished tracks", async ({
    page,
    context,
    server,
}) => {
    const devtools = await context.newCDPSession(page);
    const setQuota = (quotaSize?: number) =>
        devtools.send("Storage.overrideQuotaForOrigin", {
            origin: server.url,
            quotaSize,
        });
    // Enough for the app and one track. Set it before the database opens,
    // because Chromium remembers the free space of an open database.
    await setQuota(480 * 1024);
    await signIn(page, server);
    await startSaving(page);
    await page.goto(DEVICE_PAGE);
    await expect(
        saving(page).getByText(/this device has no free space/),
    ).toBeVisible();
    await expect(playTrack(page, opening.title)).toBeVisible();
    await expect(playTrack(page, closing.title)).toHaveCount(0);

    await setQuota();
    await expect(async () => {
        await saving(page).getByRole("button", { name: "Retry all" }).click();
        await expect(playTrack(page, closing.title)).toBeVisible({
            timeout: 1_000,
        });
    }).toPass({ timeout: 15_000 });
});

test("a browser without a secure context explains why it cannot save", async ({
    page,
    server,
}) => {
    await page.addInitScript(() =>
        Object.defineProperty(window, "isSecureContext", { value: false }),
    );
    await signIn(page, server);
    await page.goto(DEVICE_PAGE);
    await expect(page.getByText(/needs a secure address/)).toBeVisible();
    await openSaveButton(page);
    await expect(page.getByText(/needs a secure address/)).toBeVisible();
    expect(server.parts).toEqual([]);
});
