import assert from "node:assert/strict";
import test from "node:test";
import {
    getNextTrackInfo,
    isLikelyTransientStreamError,
    resolveDirectTrackSourceType,
    selectTrackStream,
} from "../../lib/audio-engine/audioPlaybackTrackPolicy";

const urls = {
    getStreamUrl: (id: string) => "library/" + id,
    getTidalStreamUrl: (id: number) => "tidal/" + id,
    getYouTubeStreamUrl: (id: string) => "video/" + id,
    getYtMusicStreamUrl: (id: string, _quality?: string, usePublic?: boolean) =>
        (usePublic ? "public/" : "linked/") + id,
};

test("selects one library or provider route for both preloads and playback", () => {
    const id = "track";
    const youtubeVideoId = "video-12345";
    const library = { url: "library/track" };
    assert.deepEqual(selectTrackStream({ id }, false, urls), library);
    assert.deepEqual(
        selectTrackStream({ id, streamSource: "peer" }, true, urls),
        library,
    );
    assert.deepEqual(
        selectTrackStream({ id, streamSource: "youtube" }, true, urls),
        library,
    );
    assert.deepEqual(
        selectTrackStream({ id, streamSource: "tidal" }, false, urls),
        library,
    );
    assert.deepEqual(
        selectTrackStream(
            { id, streamSource: "tidal", tidalTrackId: 42 },
            false,
            urls,
        ),
        { url: "tidal/42" },
    );
    assert.deepEqual(
        selectTrackStream(
            { id, streamSource: "youtube-direct", youtubeVideoId },
            true,
            urls,
        ),
        { url: "video/video-12345" },
    );
    for (const linked of [false, true]) {
        assert.deepEqual(
            selectTrackStream(
                { id, streamSource: "youtube", youtubeVideoId },
                linked,
                urls,
            ),
            {
                url: (linked ? "linked/" : "public/") + youtubeVideoId,
                youtube: { videoId: youtubeVideoId, usePublic: !linked },
            },
        );
    }
});

test("selects the next music track in queue order", () => {
    const nextTrack = getNextTrackInfo(
        [{ id: "first" }, { id: "second" }],
        0,
        false,
        [],
        "off",
    );

    assert.equal(nextTrack?.id, "second");
});

test("does not preload a podcast episode from a mixed-media queue", () => {
    const nextTrack = getNextTrackInfo(
        [{ id: "track" }, { id: "episode", itemType: "episode" }],
        0,
        false,
        [],
        "off",
    );

    assert.equal(nextTrack, null);
});

test("wraps a shuffled queue only for repeat-all playback", () => {
    const queue = [{ id: "first" }, { id: "second" }];

    assert.equal(getNextTrackInfo(queue, 0, true, [1, 0], "off"), null);
    assert.equal(getNextTrackInfo(queue, 0, true, [1, 0], "all")?.id, "second");
});

test("classifies bounded transport failures as transient", () => {
    assert.equal(
        isLikelyTransientStreamError(new Error("network timeout")),
        true,
    );
    assert.equal(
        isLikelyTransientStreamError(new Error("decode failed")),
        false,
    );
});

test("resolves peer tracks to the peer engine source type", () => {
    assert.equal(
        resolveDirectTrackSourceType({ streamSource: "peer" }),
        "peer",
    );
    assert.equal(resolveDirectTrackSourceType({}), "local");
    assert.equal(
        resolveDirectTrackSourceType({
            streamSource: "tidal",
            tidalTrackId: 42,
        }),
        "tidal",
    );
});
