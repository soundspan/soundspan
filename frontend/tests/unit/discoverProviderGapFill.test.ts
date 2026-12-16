import assert from "node:assert/strict";
import test from "node:test";
import { applyDiscoverProviderGapFill } from "../../features/discover/hooks/useDiscoverProviderGapFill";
import type { DiscoverTrack } from "../../features/discover/types";

function makeTrack(id: string, available = true): DiscoverTrack {
    return {
        id,
        title: "Title " + id,
        artist: "Artist " + id,
        album: "Album " + id,
        albumId: "album-" + id,
        isLiked: false,
        likedAt: null,
        similarity: 0.8,
        tier: "medium",
        coverUrl: null,
        available,
        duration: 200,
    };
}

const primary = {
    streamSource: "tidal" as const,
    tidalTrackId: 11,
    duration: 220,
};
const fallback = {
    streamSource: "youtube" as const,
    youtubeVideoId: "yt-first-01",
    duration: 223,
};

test("local playback never inherits provider metadata", () => {
    const stale = { ...makeTrack("1"), ...primary };
    const { tracks, providerCounts } = applyDiscoverProviderGapFill(
        [stale, makeTrack("2")],
        { 0: primary },
        { 0: fallback },
    );
    assert.deepEqual(providerCounts, { local: 2, tidal: 0, youtube: 0 });
    assert.ok(
        tracks.every(
            (track) =>
                track.sourceType === "local" &&
                track.streamSource === undefined,
        ),
    );
    assert.equal(tracks[0].tidalTrackId, undefined);
    assert.equal(stale.tidalTrackId, 11);
});

test("unmatched unavailable tracks stay local", () => {
    const { tracks } = applyDiscoverProviderGapFill([
        makeTrack("1", false),
        makeTrack("2", false),
    ]);
    assert.ok(tracks.every((track) => track.sourceType === "local"));
    assert.ok(tracks.every((track) => track.streamSource === undefined));
});

test("prefer TIDAL hits by original position even for duplicate ids", () => {
    const input = Array.from({ length: 10 }, (_, index) =>
        makeTrack("same", [3, 5, 6].includes(index)),
    );
    const { tracks, providerCounts } = applyDiscoverProviderGapFill(
        input,
        { 1: primary, 2: primary, 7: primary },
        {
            0: fallback,
            1: fallback,
            2: fallback,
            4: fallback,
            7: fallback,
            8: fallback,
        },
    );
    assert.deepEqual(providerCounts, { local: 4, tidal: 3, youtube: 3 });
    assert.equal(tracks[1].sourceType, "tidal");
    assert.equal(tracks[1].duration, 200);
    assert.equal(tracks[0].sourceType, "youtube");
    assert.equal(tracks[3].sourceType, "local");
    assert.equal(tracks[8].sourceType, "youtube");
    assert.equal(tracks[9].streamSource, undefined);
    assert.ok(input.every((track) => track.sourceType === undefined));
});
