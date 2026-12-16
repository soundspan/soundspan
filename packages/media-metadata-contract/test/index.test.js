const test = require("node:test");
const assert = require("node:assert/strict");

const contract = require("../dist/index.js");
const artistOrders = require("./artistOrders.json");

test("unranked tracks follow the shared artist order", () => {
    for (const [artists, expected] of artistOrders) {
        const indices = Array.from(artists, (_, index) => index);
        const order = contract.separateArtists(
            indices,
            (index) => artists[index],
        );
        assert.equal(order.map((index) => artists[index]).join(""), expected);
    }
});

test("peer is a canonical media source and audio-engine source", () => {
    assert.equal(contract.CANONICAL_MEDIA_SOURCE_VALUES.includes("peer"), true);
    assert.equal(contract.normalizeCanonicalMediaSource("peer"), "peer");
    assert.equal(contract.toAudioEngineSourceType("peer"), "peer");
});

test("peer legacy stream fields remain a playback-only concern", () => {
    assert.deepEqual(contract.toLegacyStreamFields({ source: "peer" }), {
        streamSource: "peer",
    });
});
