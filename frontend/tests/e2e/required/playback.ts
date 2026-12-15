import { expect, type Page } from "@playwright/test";

type PlayerWindow = Window & { fixturePlayer?: HTMLMediaElement };

/** Observe the active media element, including detached native audio players. */
export async function observePlayer(page: Page) {
    await page.addInitScript(() => {
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
            (window as PlayerWindow).fixturePlayer = this;
            return play.call(this);
        };
    });
}

/** Return the browser clock and path without URL credentials or query parameters. */
export async function mediaState(page: Page) {
    return page.evaluate(() => {
        const player = (window as PlayerWindow).fixturePlayer;
        const src = player?.currentSrc;
        return {
            path: src ? new URL(src).pathname : "",
            time: player?.currentTime ?? 0,
            paused: player?.paused ?? true,
        };
    });
}

/** Require two native clock samples on the intended active recording. */
export async function advancing(page: Page, id: string) {
    const path = "/api/library/tracks/" + id + "/stream";
    await expect
        .poll(() => mediaState(page))
        .toMatchObject({ path, paused: false });
    const start = await mediaState(page);
    await expect
        .poll(async () => {
            const state = await mediaState(page);
            return state.path === path && !state.paused
                ? state.time - start.time
                : 0;
        })
        .toBeGreaterThan(0.3);
}

/** Find the current track transport independently of the queue menu. */
export function transport(page: Page, name: string) {
    return page
        .getByRole("group", { name: "Playback controls" })
        .getByRole("button", { name, exact: true });
}
