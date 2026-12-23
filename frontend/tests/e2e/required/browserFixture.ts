import { randomUUID } from "node:crypto";
import { expect, type Page, type Route } from "@playwright/test";
import { silence } from "../fixtures/audio";
import { isolateBrowser } from "../fixtures/isolateBrowser";
import { submitLogin } from "../fixtures/login";
import { observePlayer } from "./playback";

/** Ordered synthetic library entries shared by the playback and import checks. */
export const tracks = ["First recording", "Second recording"].map(
    (title, id) => ({
        id: "fixture-" + id,
        title,
        artist: { id: "artist", name: "Artist" },
        album: { id: "album", title: "Album" },
        duration: 30,
        filePath: "fixture-" + id + ".wav",
    }),
);

type Account = "listener" | "second";
type Snapshot = {
    trackId?: string;
    currentTime?: number;
    queue?: { id: string }[];
    currentIndex?: number;
};

function forbidden(route: Route) {
    return route.fulfill({
        status: 401,
        json: { error: "Not authenticated", code: "AUTH_REQUIRED" },
    });
}

class BrowserApi {
    readonly password = randomUUID();
    private readonly sessions = new Map<string, Account>();
    private playback: Snapshot | null = null;
    authenticatedReads = 0;
    rejectedLogins = 0;
    logouts = 0;
    crossAccountWrites = 0;
    secondPlaybackReads = 0;

    seedQueue(queue: typeof tracks) {
        this.playback = {
            queue,
            trackId: queue[0].id,
            currentIndex: 0,
            currentTime: 0,
        };
    }

    savedQueue() {
        return {
            ids: this.playback?.queue?.map((track) => track.id),
            index: this.playback?.currentIndex,
        };
    }

    savedPosition(trackId: string) {
        return this.playback?.trackId === trackId
            ? (this.playback.currentTime ?? 0)
            : 0;
    }

    private signIn(route: Route) {
        const { username, password } = route.request().postDataJSON();
        if (
            password !== this.password ||
            (username !== "listener" && username !== "second")
        ) {
            this.rejectedLogins++;
            return route.fulfill({
                status: 401,
                json: { error: "Invalid credentials" },
            });
        }
        const token = randomUUID();
        this.sessions.set("Bearer " + token, username);
        return route.fulfill({
            json: {
                token,
                refreshToken: randomUUID(),
                user: profile(username),
            },
        });
    }

    private playbackState(route: Route, account: Account) {
        const method = route.request().method();
        if (method === "GET") {
            if (account === "second") this.secondPlaybackReads++;
            if (account !== "listener" || !this.playback)
                return route.fulfill({
                    contentType: "application/json",
                    body: "null",
                });
            return route.fulfill({
                json: {
                    playbackType: "track",
                    ...this.playback,
                    updatedAt: new Date().toISOString(),
                },
            });
        }
        if (method === "POST") {
            const data: Snapshot = route.request().postDataJSON();
            if (account === "listener") this.playback = data;
            else if (data.trackId || data.queue?.length)
                this.crossAccountWrites++;
        } else if (method === "DELETE" && account === "listener")
            this.playback = null;
        return route.fulfill({ json: { ok: true } });
    }

    respond(route: Route) {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (!path.startsWith("/api/")) return route.continue();
        const auth = request.headers()["authorization"];
        const account = this.sessions.get(auth);
        if (path === "/api/auth/login" && request.method() === "POST")
            return this.signIn(route);
        if (path === "/api/auth/me") {
            if (!account) return forbidden(route);
            this.authenticatedReads++;
            return route.fulfill({ json: profile(account) });
        }
        if (path === "/api/auth/logout") {
            // JWT logout is client-side. Keep issued tokens valid so a missing cleanup fails the test.
            if (request.method() === "POST") this.logouts++;
            return route.fulfill({ json: { ok: true } });
        }
        if (path === "/api/playback-state")
            return account
                ? this.playbackState(route, account)
                : forbidden(route);
        return libraryResponse(route, path);
    }
}

function profile(username: Account) {
    return { id: username, username, role: "user", onboardingComplete: true };
}

function serveRecording(route: Route) {
    const range = route.request().headers().range;
    if (!range)
        return route.fulfill({ contentType: "audio/wav", body: silence });
    const start = Number(/^bytes=(\d+)-$/.exec(range)?.[1]);
    if (!Number.isSafeInteger(start) || start >= silence.length)
        return route.fulfill({ status: 416 });
    return route.fulfill({
        status: 206,
        contentType: "audio/wav",
        headers: {
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${silence.length - 1}/${silence.length}`,
        },
        body: silence.subarray(start),
    });
}

function libraryResponse(route: Route, path: string) {
    if (path === "/api/auth/config")
        return route.fulfill({
            json: {
                localLoginEnabled: true,
                oidcEnabled: false,
                oidcProviderName: "",
            },
        });
    if (path === "/api/onboarding/status")
        return route.fulfill({
            json: { hasAccount: true, needsOnboarding: false },
        });
    if (path === "/api/system/features")
        return route.fulfill({ json: { vibeEmbeddings: true } });
    for (const track of tracks) {
        const prefix = "/api/library/tracks/" + track.id;
        if (path === prefix) return route.fulfill({ json: track });
        if (path === prefix + "/stream") return serveRecording(route);
        if (path === prefix + "/audio-info")
            return route.fulfill({
                json: {
                    codec: "PCM",
                    bitrate: 64,
                    channels: 1,
                    lossless: true,
                    sampleRate: 8000,
                    bitDepth: 8,
                },
            });
    }
    return route.fulfill({ json: [] });
}

/** Isolate API state per browser context, unless a second device joins it. Keep traffic on loopback. */
export async function fixtureApi(page: Page, api = new BrowserApi()) {
    await page.context().route("**/*", (route) => api.respond(route));
    await isolateBrowser(page);
    return api;
}

/** Open a test-only session through the deployed login UI. */
export async function login(
    page: Page,
    api: BrowserApi,
    username: Account = "listener",
) {
    await submitLogin(page, username, api.password);
    await expect(userMenu(page)).toBeVisible();
}

/** Identify the signed-in menu on either navigation layout. */
export function userMenu(page: Page) {
    return page.getByRole("button", { name: "User menu" }).first();
}

/** Sign out through the current user menu and wait for the login surface. */
export async function logout(page: Page) {
    await userMenu(page).click();
    await page.getByRole("button", { name: "Log out" }).click();
    await expect(page).toHaveURL(/\/login/);
}

/** Restore the listener's queue from the fixture API. */
export async function openQueue(page: Page, queue = tracks) {
    const api = await fixtureApi(page);
    await observePlayer(page);
    await login(page, api);
    api.seedQueue(queue);
    await page.goto("/queue");
    await expect(
        page.getByRole("link", { name: tracks[0].title, exact: true }),
    ).toBeVisible();
    return api;
}
