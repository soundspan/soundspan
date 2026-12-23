import assert from "node:assert/strict";
import test from "node:test";
import {
    historyHref,
    parseHistoryRoute,
    reviewYears,
} from "../../features/history/historyRoute";
import {
    buildHistoryQueue,
    formatPlayedAt,
    playableTracks,
    toAudioTrack,
} from "../../features/history/playedTracks";
import {
    barPercent,
    formatBucketLabel,
    peakDatum,
    shareLabel,
    sourceData,
    trendData,
} from "../../features/history/statisticsViewModel";
import type {
    PlayedTrack,
    PlayHistoryEntry,
    StatisticsRecording,
} from "../../lib/api/plays";

const parse = (query: string) =>
    parseHistoryRoute(new URLSearchParams(query), 2026);

const track = (id: string, rest: Partial<PlayedTrack> = {}): PlayedTrack => ({
    id,
    title: id,
    duration: 100,
    ...rest,
});
const removed = { isPlayable: false, reason: "track_removed", message: "Gone" };
const entry = (id: string, played: PlayedTrack): PlayHistoryEntry => ({
    id,
    playedAt: "2026-01-01T00:00:00.000Z",
    track: played,
});

test("the address selects a view and falls back on unknown values", () => {
    assert.deepEqual(parse(""), { view: "recent", year: null });
    assert.deepEqual(parse("view=nope&year=2024"), {
        view: "recent",
        year: null,
    });
    assert.deepEqual(parse("view=statistics"), {
        view: "statistics",
        year: null,
    });
    assert.deepEqual(parse("view=year&year=2024"), {
        view: "year",
        year: 2024,
    });
    for (const year of ["1969", "2027", "20x4", ""]) {
        assert.equal(parse(`view=year&year=${year}`).year, null);
    }
});

test("every view address reads back as the same view", () => {
    assert.equal(historyHref({ view: "recent", year: null }), "/my-history");
    for (const route of [
        { view: "statistics", year: null },
        { view: "year", year: null },
        { view: "year", year: 2025 },
    ] as const) {
        const query = historyHref(route).split("?")[1];
        assert.deepEqual(parse(query), route);
    }
});

test("years run from the first play to now and keep the selected year", () => {
    assert.deepEqual(reviewYears("2024-05-01", 2025, 2026), [2026, 2025, 2024]);
    assert.deepEqual(reviewYears("2026-05-01", 2025, 2026), [2026, 2025]);
    assert.deepEqual(reviewYears(null, 2026, 2026), [2026]);
    assert.deepEqual(reviewYears("2027-01-01", 2026, 2026), [2026]);
});

test("the queue skips removed tracks and starts at the clicked play", () => {
    const entries = [
        entry("p1", track("a")),
        entry("p2", track("b", { playback: removed })),
        entry("p3", track("a")),
    ];
    const queue = buildHistoryQueue(entries, entries[2]);
    assert.equal(queue?.startIndex, 1);
    assert.deepEqual(
        queue?.tracks.map(({ id }) => id),
        ["a", "a"],
    );
    assert.equal(buildHistoryQueue(entries, entries[1]), null);
});

test("remote tracks stay remote in the player", () => {
    const peer = { id: "p", name: "Peer", online: true };
    const mapped = toAudioTrack(
        track("x", { source: "federated", streamSource: "peer", peer }),
    );
    assert.equal(mapped.streamSource, "peer");
    assert.deepEqual(mapped.peer, peer);
    const tidal = toAudioTrack(
        track("tidal:1", {
            source: "tidal",
            provider: { tidalTrackId: 1, youtubeVideoId: null },
        }),
    );
    assert.equal(tidal.streamSource, "tidal");
    assert.equal(tidal.tidalTrackId, 1);
});

test("highlights contain only recordings that can be played", () => {
    const recording = (id: string, isPlayable: boolean, stored = true) =>
        ({
            id,
            playback: { isPlayable, reason: null, message: null },
            track: stored ? track(id) : null,
        }) as StatisticsRecording;
    const tracks = playableTracks([
        recording("a", true),
        recording("b", false),
        recording("c", true, false),
        recording("d", true),
    ]);
    assert.deepEqual(
        tracks.map(({ id }) => id),
        ["a", "d"],
    );
});

test("play times read relative to now, then as a date", () => {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    assert.equal(formatPlayedAt("2026-01-01T23:59:30.000Z", now), "Just now");
    assert.equal(formatPlayedAt("2026-01-01T23:30:00.000Z", now), "30m ago");
    assert.equal(formatPlayedAt("2026-01-01T20:00:00.000Z", now), "4h ago");
    assert.equal(formatPlayedAt("nonsense", now), "");
});

test("bucket labels keep their local day", () => {
    assert.equal(
        formatBucketLabel("2026-03-01", "day", "en-US"),
        "Mar 1, 2026",
    );
    assert.equal(formatBucketLabel("2026-03", "month", "en-US"), "Mar 2026");
});

test("bars share a zero baseline and the peak is the first largest", () => {
    const data = trendData({
        unit: "day",
        buckets: [
            { label: "2026-01-01", plays: 0 },
            { label: "2026-01-02", plays: 4 },
            { label: "2026-01-03", plays: 4 },
        ],
    });
    assert.equal(peakDatum(data)?.key, "2026-01-02");
    assert.equal(peakDatum(data.slice(0, 1)), null);
    assert.equal(barPercent(1, 4), 25);
    assert.equal(barPercent(0, 0), 0);
});

test("sources without plays are left out", () => {
    const data = sourceData({
        local: 2,
        peer: 0,
        tidal: 0,
        youtube: 0,
        unknown: 1,
    });
    assert.deepEqual(
        data.map(({ key, value }) => [key, value]),
        [
            ["local", 2],
            ["unknown", 1],
        ],
    );
});

test("shares never round up to complete or down to nothing", () => {
    assert.equal(shareLabel(0, 10), "0%");
    assert.equal(shareLabel(1, 1000), "less than 1%");
    assert.equal(shareLabel(999, 1000), "99%");
    assert.equal(shareLabel(1000, 1000), "100%");
    assert.equal(shareLabel(0, 0), "0%");
});
