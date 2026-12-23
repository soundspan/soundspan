import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, createElement } from "react";

GlobalRegistrator.register({ url: "http://localhost/on-this-device" });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
after(() => GlobalRegistrator.unregister());

let coverUrl = "";
const track = {
    id: "one",
    title: "Track",
    artist: { name: "Artist" },
    album: { title: "Album", coverArt: "cover" },
    duration: 60,
};
mock.module("@/lib/api", {
    exports: { api: { getCoverArtUrl: () => coverUrl } },
});
mock.module("@/lib/audio-context", {
    exports: {
        useAudioState: () => ({ playbackType: "track", currentTrack: track }),
        usePlaybackStatus: () => ({ isPlaying: true }),
        useAudioControls: () => ({}),
    },
});
mock.module("@/lib/audio-playback-context", {
    exports: { usePlaybackProgress: () => ({ currentTime: 0 }) },
});

/** Rejects an artwork address like browsers do. */
class FakeMetadata {
    readonly artwork: readonly { src: string }[];
    constructor({ artwork }: { artwork: { src: string }[] }) {
        for (const { src } of artwork) new URL(src);
        this.artwork = artwork;
    }
}

for (const [name, url, expected] of [
    ["a server path", "/api/cover/one", "http://localhost/api/cover/one"],
    ["another host", "https://music.test/one", "https://music.test/one"],
    [
        "a cover on this device",
        "blob:http://localhost/one",
        "blob:http://localhost/one",
    ],
]) {
    test(`the lock screen gets a valid address for ${name}`, async (t) => {
        const { createRoot } = await import("react-dom/client");
        const { useMediaSession } = await import("../../hooks/useMediaSession");
        const session: { metadata?: FakeMetadata } = {};
        Object.defineProperty(navigator, "mediaSession", {
            value: Object.assign(session, { setActionHandler: () => {} }),
            configurable: true,
        });
        Object.assign(globalThis, { MediaMetadata: FakeMetadata });
        coverUrl = url;
        const root = createRoot(document.createElement("div"));
        t.after(async () => {
            await act(async () => root.unmount());
            Reflect.deleteProperty(navigator, "mediaSession");
        });
        const Probe = () => {
            useMediaSession();
            return null;
        };
        await act(async () => root.render(createElement(Probe)));
        assert.equal(session.metadata?.artwork[0].src, expected);
    });
}
