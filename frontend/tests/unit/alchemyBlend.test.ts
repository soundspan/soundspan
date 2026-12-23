import assert from "node:assert/strict";
import test from "node:test";
import {
    blendBlocker,
    blendErrorMessage,
    buildBlendRequest,
} from "../../components/vibe/alchemyBlend";
import type { SeedPolarity } from "../../components/vibe/vibeModeMachine";

const tracks = new Map([
    ["t1", { title: "First Song" }],
    ["t2", { title: "Second Song" }],
]);

function ingredient(id: string, polarity: SeedPolarity = "more", weight = 1) {
    return { id, polarity, weight };
}

function apiError(status: number, message: string, data?: unknown): Error {
    return Object.assign(new Error(message), { status, data });
}

test("a blend needs two tracks and at least one to follow", () => {
    assert.match(blendBlocker([]) ?? "", /at least 2 tracks/);
    assert.match(blendBlocker([ingredient("t1")]) ?? "", /at least 2 tracks/);
    assert.match(
        blendBlocker([ingredient("t1", "less"), ingredient("t2", "less")]) ??
            "",
        /at least one track to More like/,
    );
    assert.equal(
        blendBlocker([ingredient("t1"), ingredient("t2", "less")]),
        null,
    );
});

test("directions join the request only when a track is less", () => {
    assert.deepEqual(
        buildBlendRequest([ingredient("t1"), ingredient("t2", "more", 1.5)]),
        { trackIds: ["t1", "t2"], weights: [1, 1.5] },
    );
    assert.deepEqual(
        buildBlendRequest([ingredient("t1", "less"), ingredient("t2")]),
        {
            trackIds: ["t1", "t2"],
            weights: [1, 1],
            directions: ["less", "more"],
        },
    );
});

test("missing tracks are named by title and never by id", () => {
    const message = blendErrorMessage(
        apiError(404, "Track t2 has no embedding", {
            missingTrackIds: ["t2", "clx-gone"],
        }),
        tracks,
    );

    assert.match(message, /“Second Song”, “Unknown track”/);
    assert.doesNotMatch(message, /clx-gone|t2/);
});

test("a 404 without a usable id list hides the server text", () => {
    for (const data of [undefined, {}, { missingTrackIds: "t2" }]) {
        assert.equal(
            blendErrorMessage(
                apiError(404, "Track t2 has no embedding", data),
                tracks,
            ),
            "Couldn't blend those tracks",
        );
    }
});

test("server messages pass through and transport failures use the fallback", () => {
    assert.equal(
        blendErrorMessage(apiError(422, "The tracks cancel out."), tracks),
        "The tracks cancel out.",
    );
    assert.match(
        blendErrorMessage(apiError(503, "down"), tracks),
        /Vibe matching is unavailable/,
    );
    for (const failure of [new TypeError("Failed to fetch"), "boom"]) {
        assert.equal(
            blendErrorMessage(failure, tracks),
            "Couldn't blend those tracks",
        );
    }
});
