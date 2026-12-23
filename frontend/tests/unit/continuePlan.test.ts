import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildContinuePreview,
    formatPlayedAgo,
    parseContinueLookup,
    type ContinueItem,
    type ContinueSnapshot,
} from "../../lib/audio/continuePlan";
import { buildSavedQueueWindow } from "../../lib/audio/savedQueueWindow";

function item(
    id: string,
    availability: ContinueItem["availability"] = "available",
): ContinueItem {
    return {
        availability,
        track: {
            id,
            title: `Title ${id}`,
            duration: 200,
            artist: { name: "Artist" },
            album: { title: "Album" },
        },
    };
}

function snapshot(overrides: Partial<ContinueSnapshot> = {}): ContinueSnapshot {
    return {
        lastPlayedAt: "2026-05-02T12:00:00.000Z",
        currentIndex: 1,
        currentTime: 42,
        isShuffle: false,
        shuffleOrder: null,
        items: [item("a"), item("b"), item("c")],
        ...overrides,
    };
}

const ids = (tracks: { id: string }[]) => tracks.map((track) => track.id);

test("a complete queue keeps its order, occurrence and position", () => {
    const { start, skipped } = buildContinuePreview(
        snapshot({
            items: [item("a"), item("b"), item("a"), item("c")],
            currentIndex: 2,
        }),
    );
    assert.ok(start);
    assert.deepEqual(ids(start.restore.queue), ["a", "b", "a", "c"]);
    assert.equal(start.restore.currentIndex, 2);
    assert.equal(start.restore.position, 42);
    assert.equal(start.remaining, 1);
    assert.equal(start.isSavedTrack, true);
    assert.deepEqual(skipped, []);
});

test("dropped entries rebase the index and shuffle order and are counted by reason", () => {
    const { start, skipped } = buildContinuePreview(
        snapshot({
            items: [
                item("gone", "removed"),
                item("a"),
                item("peer", "peer_offline"),
                item("b"),
                item("tidal", "provider_unavailable"),
                item("gone-too", "removed"),
            ],
            currentIndex: 3,
            isShuffle: true,
            shuffleOrder: [5, 3, 2, 0, 1, 4],
        }),
    );
    assert.ok(start);
    assert.deepEqual(ids(start.restore.queue), ["a", "b"]);
    assert.equal(start.restore.currentIndex, 1);
    assert.deepEqual(start.restore.shuffleOrder, [1, 0]);
    assert.equal(start.remaining, 1);
    assert.deepEqual(skipped, [
        { reason: "removed", count: 2 },
        { reason: "peer_offline", count: 1 },
        { reason: "provider_unavailable", count: 1 },
    ]);
});

test("an unavailable current track offers the next playable one from its beginning", () => {
    const items = [item("a"), item("b", "removed"), item("c"), item("d")];
    const sequential = buildContinuePreview(snapshot({ items })).start;
    assert.equal(sequential?.track.id, "c");
    assert.equal(sequential?.isSavedTrack, false);
    assert.equal(sequential?.restore.position, 0);

    const shuffled = buildContinuePreview(
        snapshot({ items, isShuffle: true, shuffleOrder: [2, 1, 3, 0] }),
    ).start;
    assert.equal(shuffled?.track.id, "d");
    assert.equal(shuffled?.remaining, 1);

    const last = buildContinuePreview(
        snapshot({ items: [item("a"), item("b", "removed")] }),
    ).start;
    assert.equal(last?.track.id, "a");
});

test("nothing starts when no entry can play", () => {
    const { start } = buildContinuePreview(
        snapshot({ items: [item("a", "removed"), item("b", "peer_offline")] }),
    );
    assert.equal(start, null);
});

test("a missing shuffle order stays unknown instead of being invented", () => {
    const { start } = buildContinuePreview(snapshot({ isShuffle: true }));
    assert.equal(start?.restore.isShuffle, true);
    assert.deepEqual(start?.restore.shuffleOrder, []);
});

test("malformed responses are rejected before they reach the player", () => {
    assert.deepEqual(parseContinueLookup({ status: "none" }), {
        status: "none",
    });
    assert.equal(
        parseContinueLookup({ status: "available", snapshot: snapshot() })
            .status,
        "available",
    );
    for (const value of [
        null,
        [],
        { status: "other" },
        { status: "available" },
        { status: "available", snapshot: snapshot({ currentIndex: 9 }) },
        {
            status: "available",
            snapshot: { ...snapshot(), items: [{ availability: "available" }] },
        },
    ])
        assert.throws(() => parseContinueLookup(value));
});

test("playback age uses minutes, then hours", () => {
    const at = Date.parse("2026-05-02T12:00:00.000Z");
    const ago = (minutes: number) =>
        formatPlayedAgo("2026-05-02T12:00:00.000Z", at + minutes * 60_000);
    assert.equal(ago(0.5), "just now");
    assert.equal(ago(1), "1 minute ago");
    assert.equal(ago(59), "59 minutes ago");
    assert.equal(ago(150), "2 hours ago");
});

test("the saved window rebases the index and shuffle order with the queue", () => {
    const queue = Array.from({ length: 130 }, (_, index) => index);
    const reversed = [...queue].reverse();
    const saved = buildSavedQueueWindow({
        queue,
        currentIndex: 25,
        isShuffle: true,
        shuffleIndices: reversed,
    });
    assert.equal(saved.queue.length, 100);
    assert.equal(saved.queue[saved.currentIndex], 25);
    assert.deepEqual(
        saved.shuffleOrder?.map((index) => saved.queue[index]),
        reversed.filter((index) => index >= 15 && index < 115),
    );
    for (const modes of [
        { isShuffle: false, shuffleIndices: reversed },
        { isShuffle: true, shuffleIndices: [] },
    ])
        assert.equal(
            "shuffleOrder" in
                buildSavedQueueWindow({ queue, currentIndex: 0, ...modes }),
            false,
        );
});
