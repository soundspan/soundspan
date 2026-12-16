import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithLibrary } from "../../lib/api/library";
import { WithTidal } from "../../lib/api/tidal";
import { WithYtMusic } from "../../lib/api/ytmusic";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithYtMusic(WithTidal(WithLibrary(ApiClientCore))) {}
const client = () => new Client("http://soundspan.test");

test("invalid local and remote identifiers cannot start a quality request", async (t) => {
    const api = client();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    await assert.rejects(api.getYtMusicStreamInfo("invalid"), /Invalid/);
    await assert.rejects(api.getTidalStreamInfo(-1), /Invalid/);
    await assert.rejects(api.getTidalStreamInfo(Number.NaN), /Invalid/);
    await assert.rejects(api.getLocalTrackAudioInfo(".."), /Invalid/);
    await assert.rejects(api.getLocalTrackAudioInfo("a/b"), /Invalid/);
    assert.equal(fetch.mock.callCount(), 0);
});
const videoId = "video-12345";
const yt = {
    videoId,
    abr: 160.25,
    acodec: "opus",
    duration: 123,
    content_type: "webm",
};
const tidal = {
    trackId: 23,
    quality: "HIGH",
    acodec: "aac",
    content_type: "audio/mp4",
    bit_depth: null,
    sample_rate: null,
};
const local = {
    codec: "FLAC",
    bitrate: null,
    sampleRate: 44100,
    bitDepth: 16,
    channels: 2,
    lossless: true,
};

test("quality requests honour pre-cancellation before network access", async (t) => {
    const api = client();
    const fetch = t.mock.method(globalThis, "fetch", async () =>
        Response.json({}),
    );
    const signal = AbortSignal.abort();
    await assert.rejects(
        api.getYtMusicStreamInfo(videoId, undefined, { signal }),
        { name: "AbortError" },
    );
    await assert.rejects(api.getTidalStreamInfo(23, undefined, signal), {
        name: "AbortError",
    });
    await assert.rejects(api.getLocalTrackAudioInfo("a", { signal }), {
        name: "AbortError",
    });
    assert.equal(fetch.mock.callCount(), 0);
});

test("linked and public quality requests select the corresponding audio route and discard extra fields", async (t) => {
    const api = client();
    const paths: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        const target = new URL(url);
        paths.push(target.pathname + target.search);
        return Response.json({ ...yt, url: "private" });
    });
    assert.deepEqual(await api.getYtMusicStreamInfo(videoId), yt);
    assert.deepEqual(
        await api.getYtMusicStreamInfo(videoId, "low", { usePublic: false }),
        yt,
    );
    assert.deepEqual(paths, [
        "/api/ytmusic/stream-info-public/" + videoId,
        "/api/ytmusic/stream-info/" + videoId + "?quality=low",
    ]);
});

test("TIDAL can omit measured bit depth and sample rate or report null", async (t) => {
    const api = client();
    const values = [
        { ...tidal, debug: "private" },
        { ...tidal, bit_depth: undefined, sample_rate: undefined },
        { ...tidal, bit_depth: 24, sample_rate: 96000 },
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(values.shift()),
    );
    assert.deepEqual(await api.getTidalStreamInfo(23), tidal);
    const { bit_depth, sample_rate, ...required } = tidal;
    assert.equal(bit_depth, null);
    assert.equal(sample_rate, null);
    assert.deepEqual(await api.getTidalStreamInfo(23), required);
    assert.deepEqual(await api.getTidalStreamInfo(23, "LOSSLESS"), {
        ...tidal,
        bit_depth: 24,
        sample_rate: 96000,
    });
});

test("source and playback requests preserve nullable measurements and encoded track identity", async (t) => {
    const api = client();
    const paths: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
        const target = new URL(url);
        paths.push(target.pathname + target.search);
        return Response.json({ ...local, diagnostic: "private" });
    });
    assert.deepEqual(await api.getLocalTrackAudioInfo("a?#"), local);
    assert.deepEqual(
        await api.getLocalTrackAudioInfo("a?#", {
            playback: true,
            quality: "low",
        }),
        local,
    );
    assert.deepEqual(paths, [
        "/api/library/tracks/a%3F%23/audio-info",
        "/api/library/tracks/a%3F%23/audio-info?playback=true&quality=low",
    ]);
});

test("malformed and unrelated measurements never reach the player", async (t) => {
    const api = client();
    const replies: unknown[] = [
        { ...yt, videoId: "video-99999" },
        { ...yt, acodec: {} },
        { ...yt, abr: -1 },
        { ...tidal, trackId: 24 },
        { ...tidal, sample_rate: "private" },
        { ...tidal, quality: [] },
        { ...local, lossless: "false" },
        { ...local, codec: {} },
        null,
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(replies.shift()),
    );
    for (const read of [
        () => api.getYtMusicStreamInfo(videoId),
        () => api.getTidalStreamInfo(23),
        () => api.getLocalTrackAudioInfo("track"),
    ]) {
        for (let i = 0; i < 3; i++) {
            await assert.rejects(read(), {
                message: "Invalid audio quality response",
            });
        }
    }
    assert.equal(replies.length, 0);
});
