import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithSettings } from "../../lib/api/settings";
import { WithTidal } from "../../lib/api/tidal";
import { WithYtMusic } from "../../lib/api/ytmusic";
import { WithLibrary } from "../../lib/api/library";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithSettings(
    WithYtMusic(WithTidal(WithLibrary(ApiClientCore))),
) {}
const song = { artist: "Artist", title: "Title" };

test("cancelled status, mapping and provider requests never reach the network", async (t) => {
    const client = new Client("http://soundspan.test");
    const stop = new AbortController();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    stop.abort();
    await assert.rejects(client.getSettings(stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.getTidalStreamingStatus(stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.getAlbumMappings("album", stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.matchTidalBatch([song], stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.getYtMusicStatus(stop.signal), {
        name: "AbortError",
    });
    await assert.rejects(client.matchYtMusicBatch([song], stop.signal), {
        name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 0);
});

test("YouTube Music mixes stop before a cancelled request can reach the network", async (t) => {
    const client = new Client("http://soundspan.test");
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({ mixes: [] }),
    );
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(client.getYtMusicMixes(stop.signal), {
        name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 0);
});

test("personal replies keep only recognized shelf, genre and mix fields", async (t) => {
    const client = new Client("http://soundspan.test");
    const item = {
        title: "Title",
        type: "playlist",
        playlistId: "list",
        subtitle: "Music",
        thumbnailUrl: null,
    };
    const group = {
        name: "Group",
        path: "group",
        hasPlaylists: false,
        imageUrl: null,
    };
    const mix = {
        title: "Mix",
        mixId: "mix",
        subTitle: "Details",
        thumbnailUrl: null,
    };
    const image = { url: "https://example.com/image", width: 240 };
    const yt = {
        title: "Video",
        playlistId: "yt",
        description: "Info",
        count: null,
        thumbnails: [image],
    };
    const extra = { extra: "private-marker" };
    const replies = [
        {
            shelves: [
                { title: "T", contents: [{ ...item, ...extra }], ...extra },
            ],
        },
        { shelves: [] },
        { genres: [{ ...group, ...extra }] },
        { moods: [group] },
        { mixes: [{ ...mix, ...extra }] },
        { mixes: [{ ...yt, ...extra, thumbnails: [{ ...image, ...extra }] }] },
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ ...replies.shift(), ...extra }),
    );
    assert.deepEqual(await client.getTidalHomeShelves(), {
        shelves: [{ title: "T", contents: [item] }],
    });
    assert.deepEqual(await client.getTidalExploreShelves(), { shelves: [] });
    assert.deepEqual(await client.getTidalGenres(), { genres: [group] });
    assert.deepEqual(await client.getTidalMoods(), { moods: [group] });
    assert.deepEqual(await client.getTidalMixes(), { mixes: [mix] });
    assert.deepEqual(await client.getYtMusicMixes(), { mixes: [yt] });
});

test("invalid browse results reject at the API boundary without echoing diagnostics", async (t) => {
    const client = new Client("http://soundspan.test");
    const cases = [
        [
            () => client.getTidalHomeShelves(),
            { shelves: [{ title: "one", contents: [null] }] },
        ],
        [() => client.getTidalExploreShelves(), { shelves: null }],
        [
            () => client.getTidalGenres(),
            {
                genres: [
                    {
                        name: "false",
                        path: "path",
                        hasPlaylists: "false",
                        imageUrl: null,
                    },
                ],
            },
        ],
        [() => client.getTidalMoods(), { moods: {} }],
        [
            () => client.getTidalMixes(),
            {
                mixes: [
                    { title: "a", mixId: "b", thumbnailUrl: 1, subTitle: "C" },
                ],
            },
        ],
        [
            () => client.getYtMusicMixes(),
            {
                mixes: [
                    {
                        playlistId: "",
                        title: "a",
                        description: "a",
                        count: null,
                        thumbnails: [],
                    },
                ],
            },
        ],
        [
            () => client.getYtMusicMixes(),
            {
                mixes: [
                    {
                        playlistId: "yt",
                        title: "a",
                        description: "info",
                        count: null,
                        thumbnails: [{ width: "wrong", url: 1 }],
                    },
                ],
            },
        ],
    ] as const;
    let next: unknown;
    t.mock.method(globalThis, "fetch", async () => Response.json(next));
    for (const [read, body] of cases) {
        next = { ...body, detail: "private-marker" };
        await assert.rejects(
            async () => {
                await read();
            },
            { message: "Invalid browse response" },
        );
    }
});

test("album IDs stay within the mapping path and batches use the existing POST payload", async (t) => {
    const client = new Client("http://soundspan.test");
    const calls: unknown[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
            calls.push([
                new URL(url).pathname,
                init.method ?? "GET",
                init.body ?? null,
            ]);
            return Response.json({ matches: [null], mappings: [] });
        },
    );
    await client.getAlbumMappings("a/b?size=42");
    await client.matchTidalBatch([song]);
    await client.matchYtMusicBatch([song]);
    assert.deepEqual(calls, [
        ["/api/track-mappings/album/a%2Fb%3Fsize%3D42", "GET", null],
        [
            "/api/tidal-streaming/match-batch",
            "POST",
            JSON.stringify({ tracks: [song] }),
        ],
        [
            "/api/ytmusic/match-batch",
            "POST",
            JSON.stringify({ tracks: [song] }),
        ],
    ]);
});

test("abandoned TIDAL browse requests cannot join a new connection", async (t) => {
    const client = new Client("http://soundspan.test");
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    const stop = new AbortController();
    stop.abort();
    for (const read of [
        () => client.getTidalHomeShelves(stop.signal),
        () => client.getTidalExploreShelves(stop.signal),
        () => client.getTidalGenres(stop.signal),
        () => client.getTidalMoods(stop.signal),
        () => client.getTidalMixes(stop.signal),
    ]) {
        await assert.rejects(read(), { name: "AbortError" });
    }
    assert.equal(fetch.mock.callCount(), 0);
});
