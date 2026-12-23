import assert from "node:assert/strict";
import test from "node:test";
import type { QueueItem, TrackQueueItem } from "../../lib/queue-item.ts";
import {
    appendShuffleIndices,
    buildStationRequest,
    claimTrack,
    dropUpcoming,
    isRunningLow,
    isStationItem,
    tagStationTracks,
    type QueuePosition,
} from "../../lib/station/stationQueue.ts";

const track = (
    id: string,
    extra: Partial<TrackQueueItem> = {},
): TrackQueueItem => ({
    id,
    title: id,
    artist: { name: `artist ${id}` },
    album: { title: "Album" },
    duration: 180,
    ...extra,
});
const station = (id: string) => track(id, { stationId: "s" });
const episode: QueueItem = {
    itemType: "episode",
    id: "show:1",
    title: "Episode",
    podcastTitle: "Show",
    podcastId: "show",
    episodeId: "1",
    coverUrl: null,
    duration: 60,
};
const position = (
    queue: QueueItem[],
    currentIndex = 0,
    shuffleIndices?: number[],
): QueuePosition => ({
    queue,
    currentIndex,
    isShuffle: shuffleIndices !== undefined,
    shuffleIndices: shuffleIndices ?? [],
});
const ids = (queue: readonly QueueItem[]) => queue.map((item) => item.id);
const fromStation = (item: QueueItem) => isStationItem(item, "s");

test("the queue runs low at five upcoming items, in play order", () => {
    const queue = Array.from({ length: 10 }, (_, index) => track(`t${index}`));
    assert.equal(isRunningLow(position(queue, 3)), false);
    assert.equal(isRunningLow(position(queue, 4)), true);
    // The last queue position plays first in this shuffle order.
    const shuffled = [9, 0, 1, 2, 3, 4, 5, 6, 7, 8];
    assert.equal(isRunningLow(position(queue, 9, shuffled)), false);
    assert.equal(isRunningLow(position(queue, 3, shuffled)), true);
});

test("dropping station songs keeps history, the playing song and additions", () => {
    const queue = [station("a"), station("b"), track("mine"), station("c")];
    const { queue: kept, currentIndex } = dropUpcoming(
        position(queue, 0),
        fromStation,
    );
    assert.deepEqual(ids(kept), ["a", "mine"]);
    assert.equal(currentIndex, 0);
});

test("dropping in shuffle order keeps the order of what stays", () => {
    const queue = [
        station("a"),
        track("mine"),
        station("b"),
        station("c"),
        track("too"),
    ];
    // Played: b. Playing: c. Upcoming: too, a, mine.
    const result = dropUpcoming(
        position(queue, 3, [2, 3, 4, 0, 1]),
        fromStation,
    );
    assert.deepEqual(ids(result.queue), ["mine", "b", "c", "too"]);
    assert.equal(result.queue[result.currentIndex].id, "c");
    assert.deepEqual(
        result.shuffleIndices.map((index) => result.queue[index].id),
        ["b", "c", "too", "mine"],
    );
});

test("appending extends a shuffle order and leaves an empty one empty", () => {
    assert.deepEqual(appendShuffleIndices([1, 0], 2), [1, 0, 2, 3]);
    assert.deepEqual(appendShuffleIndices([], 2), []);
});

test("a song that the listener picks loses the station tag", () => {
    const [tagged] = tagStationTracks([track("a")], "s");
    assert.equal(isStationItem(tagged, "s"), true);
    assert.equal(isStationItem(tagged, "other"), false);
    assert.equal(isStationItem(claimTrack(tagged), "s"), false);
    assert.equal(isStationItem(episode, "s"), false);
});

test("the request lists songs in play order with their source", () => {
    const queue = [
        track("local"),
        episode,
        track("tidal:7", { streamSource: "tidal", tidalTrackId: 7 }),
        track("peer", { source: "federated", streamSource: "peer" }),
        track("yt:v", { streamSource: "youtube", youtubeVideoId: "v" }),
    ];
    const request = buildStationRequest(position(queue, 4, [2, 4, 0, 1, 3]));
    assert.deepEqual(request.recentTracks, [
        { source: "tidal", id: "7" },
        { source: "youtube", id: "v" },
        { source: "library", id: "local" },
        { source: "library", id: "peer" },
    ]);
    assert.equal(request.recentArtists.at(-1), "artist peer");
});

test("a long queue sends only its newest songs and artists", () => {
    const queue = Array.from({ length: 260 }, (_, index) => track(`t${index}`));
    const request = buildStationRequest(position(queue, 259));
    assert.equal(request.recentTracks.length, 200);
    assert.equal(request.recentTracks.at(-1)?.id, "t259");
    assert.equal(request.recentArtists.length, 50);
});
