import assert from "node:assert/strict";
import { after, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { Track } from "../../lib/audio-state-context";
import { ApiClientCore } from "../../lib/api/core";
import { WithLibrary } from "../../lib/api/library";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithLibrary(ApiClientCore) {}

const song = {
    id: "track",
    title: "First",
    duration: 210,
    filePath: null,
    loudnessLufs: -12,
    artist: { id: "artist", name: "Performer" },
    album: {
        id: "album",
        title: "Record",
        coverArt: null,
        albumTruePeakDb: -1,
    },
} satisfies Track;

test("radio skips unusable rows and preserves the order and metadata of playable tracks", async (t) => {
    const client = new Client("http://soundspan.test");
    const second = {
        ...song,
        id: "second",
        duration: 0,
        filePath: "library/track.flac",
        audioFeatures: { bpm: 90 },
    };
    const sourceFeatures = { energy: 0.5 };
    const rows = [
        null,
        song,
        { ...song, id: "" },
        { ...song, duration: -1 },
        { ...song, artist: { name: 42 } },
        { ...song, album: null },
        { ...song, filePath: 123 },
        { ...song, album: { ...song.album, coverArt: {} } },
        { ...song, title: [] },
        { ...song, duration: "30" },
        second,
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json({ tracks: rows, sourceFeatures }),
    );
    assert.deepEqual(await client.getRadioTracks("vibe", "source"), {
        tracks: [song, second],
        sourceFeatures,
    });
});

test("radio distinguishes empty stations from malformed or oversized responses", async (t) => {
    const client = new Client("http://soundspan.test");
    const tracks = [song, song];
    const replies = [
        { tracks: [] },
        null,
        { tracks: "invalid" },
        { tracks },
        { tracks },
    ];
    t.mock.method(globalThis, "fetch", async () =>
        Response.json(replies.shift()),
    );
    assert.deepEqual(await client.getRadioTracks("artist", "id"), {
        tracks: [],
    });
    for (let i = 0; i < 3; i++) {
        await assert.rejects(
            client.getRadioTracks("artist", "id", 1),
            /Invalid radio response/,
        );
    }
    const liked = await client.getRadioTracks(
        "liked",
        undefined,
        tracks.length,
    );
    assert.equal(liked.tracks.length, tracks.length);
});
