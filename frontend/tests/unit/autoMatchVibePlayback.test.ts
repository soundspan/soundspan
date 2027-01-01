import assert from "node:assert/strict";
import test from "node:test";
import { shouldAutoMatchVibeAtQueueEnd } from "../../components/player/autoMatchVibePlayback";

test("triggers auto Match Vibe when queue is at the final track", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        true,
    );
});

test("does not trigger when playback is not a track queue", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "podcast",
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        false,
    );
});

test("does not trigger when playback type is null", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: null,
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        false,
    );
});

test("does not trigger before reaching the final queue track", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 12,
            currentIndex: 5,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        false,
    );
});

test("does not trigger during Listen Together sessions", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: true,
        }),
        false,
    );
});

test("does not trigger when repeat mode is enabled", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "all",
            isListenTogether: false,
        }),
        false,
    );
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 12,
            currentIndex: 11,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "one",
            isListenTogether: false,
        }),
        false,
    );
});

test("does not trigger when the queue length is zero or negative", () => {
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: 0,
            currentIndex: 0,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        false,
    );
    assert.equal(
        shouldAutoMatchVibeAtQueueEnd({
            playbackType: "track",
            queueLength: -2,
            currentIndex: 0,
            isShuffle: false,
            shuffleIndices: [],
            repeatMode: "off",
            isListenTogether: false,
        }),
        false,
    );
});

const shuffledQueue = {
    playbackType: "track" as const,
    queueLength: 4,
    isShuffle: true,
    repeatMode: "off" as const,
    isListenTogether: false,
};

test("does not trigger at the last queue position while shuffled songs remain", () => {
    for (const shuffleIndices of [
        [3, 0, 2, 1],
        [0, 3, 2, 1],
        [0, 2, 3, 1],
    ]) {
        assert.equal(
            shouldAutoMatchVibeAtQueueEnd({
                ...shuffledQueue,
                currentIndex: 3,
                shuffleIndices,
            }),
            false,
        );
    }
});

test("triggers at the end of the shuffle order, wherever that song is in the queue", () => {
    for (const shuffleIndices of [
        [0, 3, 2, 1],
        [0, 2, 1, 3],
        [3, 2, 1, 0],
    ]) {
        assert.equal(
            shouldAutoMatchVibeAtQueueEnd({
                ...shuffledQueue,
                currentIndex: shuffleIndices[3],
                shuffleIndices,
            }),
            true,
        );
    }
});

test("repeat keeps auto Match Vibe off at the end of the shuffle order", () => {
    for (const repeatMode of ["one", "all"] as const) {
        assert.equal(
            shouldAutoMatchVibeAtQueueEnd({
                ...shuffledQueue,
                repeatMode,
                currentIndex: 1,
                shuffleIndices: [0, 3, 2, 1],
            }),
            false,
        );
    }
});

test("a single song is the end of the queue with and without shuffle", () => {
    for (const isShuffle of [true, false]) {
        assert.equal(
            shouldAutoMatchVibeAtQueueEnd({
                ...shuffledQueue,
                isShuffle,
                queueLength: 1,
                currentIndex: 0,
                shuffleIndices: [0],
            }),
            true,
        );
    }
});

test("list order decides while shuffle is off or has no complete order", () => {
    for (const order of [
        { isShuffle: false, shuffleIndices: [3, 0, 2, 1] },
        { isShuffle: true, shuffleIndices: [] },
        { isShuffle: true, shuffleIndices: [0, 1] },
    ]) {
        const isEndAt = (currentIndex: number) =>
            shouldAutoMatchVibeAtQueueEnd({
                ...shuffledQueue,
                ...order,
                currentIndex,
            });
        assert.equal(isEndAt(3), true);
        assert.equal(isEndAt(1), false);
    }
});
