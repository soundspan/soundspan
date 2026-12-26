import { expect, test, type Page } from "@playwright/test";
import { silence } from "../fixtures/audio";
import { fixtureApi, login, tracks } from "./browserFixture";
import { mediaState, observePlayer } from "./playback";

const external = {
    episode: "https://podcast-host.example/episode.jpg",
    artist: "https://artist-host.example/artist.jpg",
    video: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
};
const deezerPreview = "https://cdnt-preview.dzcdn.net/api/1/1/preview.mp3";
const episode = {
    itemType: "episode",
    id: "podcast:episode",
    podcastId: "podcast",
    episodeId: "episode",
    title: "First episode",
    podcastTitle: "Fixture podcast",
    coverUrl: external.episode,
    duration: 30,
};

/** Collect what the enforced policy blocks, across navigations. */
async function observeViolations(page: Page) {
    const violations: string[] = [];
    await page.exposeFunction("reportViolation", (violation: string) => {
        violations.push(violation);
    });
    await page.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
            void (
                window as unknown as {
                    reportViolation: (violation: string) => Promise<void>;
                }
            ).reportViolation(
                `${event.effectiveDirective} ${event.blockedURI}`,
            );
        });
    });
    return violations;
}

/** Open a page and prove that the browser enforces its policy. */
async function openEnforced(page: Page, path: string) {
    const response = await page.goto(path);
    expect(response?.headers()["content-security-policy"]).toContain(
        "script-src 'self' 'nonce-",
    );
}

/** Answer the image proxies and record which proxy received which address. */
async function observeProxiedImages(page: Page) {
    const requested = new Set<string>();
    await page.route(
        /\/api\/(library\/cover-art|browse\/ytmusic\/image)\?/,
        (route) => {
            const url = new URL(route.request().url());
            requested.add(`${url.pathname} ${url.searchParams.get("url")}`);
            return route.fulfill({
                contentType: "image/svg+xml",
                body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
            });
        },
    );
    return requested;
}

/** Require decoded pixels, because a blocked image still occupies its box. */
async function expectPicture(page: Page, name: string) {
    await expect
        .poll(() =>
            page
                .getByRole("img", { name })
                .first()
                .evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBeGreaterThan(0);
}

async function mixedQueue(page: Page) {
    await page.route("**/api/playback-state", (route) =>
        route.fulfill({
            json: {
                playbackType: "track",
                trackId: tracks[0].id,
                queue: [tracks[0], episode],
                currentIndex: 0,
                currentTime: 0,
                updatedAt: new Date().toISOString(),
            },
        }),
    );
    await page.route("**/api/search/discover/similar?*", (route) =>
        route.fulfill({
            json: {
                similarArtists: [
                    { name: "Related artist", image: external.artist },
                ],
            },
        }),
    );
}

async function videoLookup(page: Page) {
    await page.route(/\/api\/search(\/(catalog\/\w+|discover))?\?/, (route) =>
        route.fulfill({ status: 503, json: { error: "Not available" } }),
    );
    await page.route("**/api/youtube/info?*", (route) =>
        route.fulfill({
            json: {
                videoId: "dQw4w9WgXcQ",
                title: "Fixture video",
                uploader: "Fixture channel",
                duration: 30,
                thumbnail: external.video,
                uploadDate: "20250101",
            },
        }),
    );
}

test("external artwork loads through the server under the enforced policy", async ({
    page,
}) => {
    const violations = await observeViolations(page);
    const api = await fixtureApi(page);
    const proxied = await observeProxiedImages(page);
    await mixedQueue(page);
    await videoLookup(page);
    await login(page, api);

    await openEnforced(page, "/queue");
    await expectPicture(page, episode.podcastTitle);
    await page.getByRole("button", { name: "Open overlay player" }).click();
    await page.getByRole("button", { name: "Related", exact: true }).click();
    await expectPicture(page, "Related artist");
    await openEnforced(
        page,
        "/search?q=" +
            encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
    );
    await expectPicture(page, "Fixture video");

    await expect
        .poll(() => [...proxied].sort())
        .toEqual([
            `/api/browse/ytmusic/image ${external.video}`,
            `/api/library/cover-art ${external.artist}`,
            `/api/library/cover-art ${external.episode}`,
        ]);
    expect(violations).toEqual([]);
});

test("a missing playlist song plays its Deezer preview under the enforced policy", async ({
    page,
}) => {
    const violations = await observeViolations(page);
    const api = await fixtureApi(page);
    await observePlayer(page);
    await page.route("**/api/playlists/missing", (route) =>
        route.fulfill({
            json: {
                id: "missing",
                name: "Imported playlist",
                isOwner: true,
                items: [],
                pendingTracks: [
                    {
                        id: "pending",
                        type: "pending",
                        sort: 0,
                        pending: {
                            id: "pending",
                            artist: "Artist",
                            title: "Missing song",
                            album: "Album",
                        },
                    },
                ],
            },
        }),
    );
    await page.route(
        "**/api/playlists/missing/pending/pending/preview",
        (route) => route.fulfill({ json: { previewUrl: deezerPreview } }),
    );
    await page.route(deezerPreview, (route) =>
        route.fulfill({ contentType: "audio/wav", body: silence }),
    );
    await login(page, api);
    await openEnforced(page, "/playlist/missing");
    await page.getByTitle("Play 30s Deezer preview").click();

    await expect
        .poll(async () => {
            const { path, time } = await mediaState(page);
            return path === new URL(deezerPreview).pathname ? time : 0;
        })
        .toBeGreaterThan(0.3);
    expect(violations).toEqual([]);
});
