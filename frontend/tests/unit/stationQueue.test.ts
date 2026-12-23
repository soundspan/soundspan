import assert from "node:assert/strict";
import test from "node:test";
import type { QueueItem, TrackQueueItem } from "../../lib/queue-item.ts";
import {
    appendShuffleIndices,
    buildStationRequest,
    claimTrack,
    dropRemoteStationSongs,
    dropUpcoming,
    isRunningLow,
    isStationItem,
    MAX_PLAYED_STATION_SONGS,
    rememberHeard,
    tagStationTracks,
    trimPlayedSongs,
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

const remote = (id: string, stationId?: string) =>
    track(id, { stationId, streamSource: "peer" });

test("leaving remote sources drops played and upcoming station songs only", () => {
    const queue = [
        remote("heard", "s"),
        remote("mine"),
        remote("playing", "s"),
        station("local"),
        remote("next", "s"),
    ];
    // Played: heard, mine. Playing: playing. Upcoming: next, local.
    const { position: kept, heard } = dropRemoteStationSongs(
        position(queue, 2, [0, 1, 2, 4, 3]),
        "s",
    );
    assert.deepEqual(ids(kept.queue), ["mine", "playing", "local"]);
    assert.equal(kept.queue[kept.currentIndex].id, "playing");
    assert.deepEqual(kept.shuffleIndices, [0, 1, 2]);
    // Upcoming songs were not heard.
    assert.deepEqual(
        heard.map(({ ref }) => ref?.id),
        ["heard"],
    );
});

test("the queue keeps 50 played station songs and everything else", () => {
    const played = Array.from({ length: 60 }, (_, index) =>
        station(`p${index}`),
    );
    const queue = [track("mine"), ...played, station("now"), station("next")];
    const { position: kept, heard } = trimPlayedSongs(position(queue, 61), "s");
    assert.equal(kept.queue.length, 1 + MAX_PLAYED_STATION_SONGS + 2);
    assert.deepEqual(ids(kept.queue).slice(0, 2), ["mine", "p10"]);
    assert.equal(kept.queue[kept.currentIndex].id, "now");
    assert.equal(heard.length, 10);
    const { recentTracks } = buildStationRequest(kept, heard);
    assert.equal(recentTracks.length, queue.length);
    assert.equal(recentTracks[0].id, "p0");
    assert.equal(recentTracks.at(-1)?.id, "next");
});

test("trimming follows the shuffle order", () => {
    const queue = Array.from({ length: 53 }, (_, index) =>
        station(`p${index}`),
    );
    // The highest position played first. Position 0 plays now.
    const order = queue.map((_item, index) => 52 - index);
    const { position: kept, heard } = trimPlayedSongs(
        position(queue, 0, order),
        "s",
    );
    assert.deepEqual(
        heard.map(({ ref }) => ref?.id),
        ["p52", "p51"],
    );
    assert.equal(kept.queue[kept.currentIndex].id, "p0");
    assert.equal(kept.shuffleIndices.length, 51);
    assert.equal(kept.shuffleIndices.at(-1), 0);
});

test("songs that left the queue are remembered up to the request limit", () => {
    const heard = Array.from({ length: 150 }, (_, index) => ({
        ref: { source: "library" as const, id: `h${index}` },
        artist: "a",
    }));
    const all = rememberHeard(heard, heard);
    assert.equal(all.length, 200);
    assert.equal(all.at(-1)?.ref?.id, "h149");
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
