import {
    CONTINUE_WINDOW_MS,
    chooseContinuation,
    clampContinuationPosition,
    isSameListening,
    parseShuffleOrder,
    resolveContinuationItem,
    type SavedPlaybackRow,
    type SavedTrack,
} from "../playbackContinuationPolicy";
import type { UnifiedLocalTrackRecord } from "../unifiedTrackResponse";

const now = new Date("2026-05-02T12:00:00.000Z");
const ago = (ms: number) => new Date(now.getTime() - ms);
const music = (id: string) => ({ itemType: "track", id, title: id });
const episode = { itemType: "episode", id: "pod:ep" };

function row(overrides: Partial<SavedPlaybackRow> = {}): SavedPlaybackRow {
    return {
        playbackType: "track",
        trackId: "b",
        queue: [music("a"), music("b")],
        currentIndex: 1,
        currentTime: 42,
        isShuffle: false,
        shuffleOrder: null,
        isMixedQueue: false,
        lastPlayedAt: ago(60_000),
        ...overrides,
    };
}

function saved(overrides: Partial<SavedTrack> = {}): SavedTrack {
    return {
        itemType: "track",
        id: "a",
        title: "Saved title",
        duration: 200,
        mediaSource: undefined,
        streamSource: undefined,
        artist: { id: "artist", name: "Saved artist" },
        album: { id: "album", title: "Saved album", coverArt: "cover" },
        ...overrides,
    };
}

function catalogRow(
    overrides: Partial<UnifiedLocalTrackRecord> = {},
): UnifiedLocalTrackRecord {
    return {
        id: "a",
        title: "Catalog title",
        duration: 210,
        origin: "LOCAL",
        loudnessLufs: -9,
        truePeakDb: -1,
        album: {
            id: "album",
            title: "Catalog album",
            coverUrl: "catalog-cover",
            albumLoudnessLufs: -10,
            albumTruePeakDb: -0.5,
            artist: { id: "artist", name: "Catalog artist" },
        },
        ...overrides,
    };
}

function peerRow(outboundStatus: "ACTIVE" | "OFFLINE") {
    return catalogRow({
        origin: "FEDERATED",
        federationPeer: { id: "peer", name: "Friend", outboundStatus },
    });
}

describe("parseShuffleOrder", () => {
    it("accepts only a permutation of the queue indices", () => {
        expect(parseShuffleOrder([2, 0, 1], 3)).toEqual([2, 0, 1]);
        for (const invalid of [
            [0, 1],
            [0, 1, 1],
            [0, 1, 3],
            [0, 1, -1],
            [0, 1, 1.5],
            ["0", 1, 2],
            null,
            undefined,
        ])
            expect(parseShuffleOrder(invalid, 3)).toBeNull();
        expect(parseShuffleOrder([], 0)).toBeNull();
    });

    it("rejects an array of the wrong size without reading its elements", () => {
        let reads = 0;
        const oversized = new Proxy(new Array(5_000_000), {
            get(target, key, receiver) {
                if (key !== "length") reads += 1;
                return Reflect.get(target, key, receiver);
            },
        });
        expect(parseShuffleOrder(oversized, 3)).toBeNull();
        expect(reads).toBe(0);
        const long = Array.from({ length: 101 }, (_, index) => index);
        expect(parseShuffleOrder(long, 101)).toBeNull();
        expect(parseShuffleOrder(long.slice(0, 100), 100)).toHaveLength(100);
    });
});

describe("clampContinuationPosition", () => {
    it.each([
        [42, 200, 42],
        [-3, 200, 0],
        [Number.NaN, 200, 0],
        [194.9, 200, 194.9],
        [195, 200, 0],
        [900, 200, 0],
        [42, 0, 0],
        [42, -1, 0],
        [42, Number.NaN, 0],
    ])("maps %p in a %p second track to %p", (seconds, duration, expected) => {
        expect(clampContinuationPosition(seconds, duration)).toBe(expected);
    });
});

describe("chooseContinuation", () => {
    it("returns the first consistent recent queue and skips spoken audio", () => {
        const choice = chooseContinuation(
            [
                row({ playbackType: "audiobook", trackId: null, queue: null }),
                row({
                    playbackType: "podcast",
                    trackId: null,
                    queue: [episode],
                }),
                row({ isShuffle: true, shuffleOrder: [1, 0] }),
                row({ currentTime: 99 }),
            ],
            now,
        );
        expect(choice).toMatchObject({
            status: "available",
            queue: {
                currentIndex: 1,
                currentTime: 42,
                isShuffle: true,
                shuffleOrder: [1, 0],
            },
        });
    });

    it("keeps the saved occurrence of a repeated track", () => {
        const choice = chooseContinuation(
            [
                row({
                    trackId: "a",
                    queue: [music("a"), music("b"), music("a")],
                    currentIndex: 2,
                }),
            ],
            now,
        );
        expect(choice).toMatchObject({
            status: "available",
            queue: { currentIndex: 2 },
        });
    });

    it.each([
        ["an episode in the queue", { queue: [music("b"), episode] }],
        [
            "a podcast playing from a queue with music",
            { playbackType: "podcast", queue: [episode, music("a")] },
        ],
        ["a current track that is not at the index", { trackId: "a" }],
        ["an index past the queue", { currentIndex: 7 }],
        ["episodes outside the saved part", { isMixedQueue: true }],
        [
            "music outside the saved part",
            {
                playbackType: "podcast",
                trackId: null,
                queue: [episode],
                isMixedQueue: true,
            },
        ],
        ["no current track", { trackId: null }],
        ["an empty queue", { queue: null }],
        ["a malformed entry", { queue: [{ title: "no id" }, music("b")] }],
    ])("reports a recent snapshot with %s as unsupported", (_name, change) => {
        expect(chooseContinuation([row(change)], now)).toEqual({
            status: "unsupported",
        });
    });

    it("offers an older recent queue behind an unsupported one", () => {
        expect(
            chooseContinuation([row({ trackId: "a" }), row()], now).status,
        ).toBe("available");
    });

    it("includes exactly 24 hours and reports older music as stale", () => {
        const edge = row({ lastPlayedAt: ago(CONTINUE_WINDOW_MS) });
        const old = row({ lastPlayedAt: ago(CONTINUE_WINDOW_MS + 1) });
        const oldMixed = row({
            queue: [episode, music("b")],
            lastPlayedAt: ago(CONTINUE_WINDOW_MS + 1),
        });
        expect(chooseContinuation([edge], now).status).toBe("available");
        expect(chooseContinuation([old], now)).toEqual({ status: "stale" });
        expect(chooseContinuation([oldMixed], now)).toEqual({ status: "none" });
        expect(chooseContinuation([row({ trackId: "a" }), old], now)).toEqual({
            status: "unsupported",
        });
        expect(chooseContinuation([], now)).toEqual({ status: "none" });
    });
});

describe("isSameListening", () => {
    const at = (mediaId: string | null, ...ids: string[]) => ({
        mediaId,
        queue: ids.map(music),
    });

    it.each([
        ["the same track", at("a", "a"), at("a", "z", "a"), true],
        ["a later window", at("a", "a", "b"), at("k", "a", "k"), true],
        ["an earlier track", at("k", "a", "k"), at("a", "a"), true],
        ["a save without a queue", at("a", "a", "b"), at("b"), true],
        ["another queue", at("a", "a", "b"), at("x", "b", "x"), false],
        ["no current media", at(null), at(null), false],
    ])("compares a stored queue with %s", (_name, stored, saved, expected) => {
        expect(isSameListening(stored, saved)).toBe(expected);
    });

    it("treats a malformed stored queue as unrelated", () => {
        expect(
            isSameListening({ mediaId: "a", queue: { a: 1 } }, at("b", "b")),
        ).toBe(false);
    });
});

describe("resolveContinuationItem", () => {
    const catalog = (value: UnifiedLocalTrackRecord) =>
        new Map([[value.id, value]]);
    const connected = { tidal: true, youtube: true };
    const disconnected = { tidal: false, youtube: false };

    it("refreshes a library entry with loudness the snapshot lacks", () => {
        const item = resolveContinuationItem(
            saved(),
            catalog(catalogRow()),
            disconnected,
        );
        expect(item).toMatchObject({
            availability: "available",
            track: {
                title: "Catalog title",
                duration: 210,
                source: "local",
                mediaSource: "local",
                loudnessLufs: -9,
                truePeakDb: -1,
                album: {
                    coverArt: "catalog-cover",
                    albumLoudnessLufs: -10,
                    albumTruePeakDb: -0.5,
                },
            },
        });
        expect(item.track).not.toHaveProperty("streamSource");
    });

    it("keeps the saved title of an entry that left the library", () => {
        expect(
            resolveContinuationItem(saved(), new Map(), disconnected),
        ).toMatchObject({
            availability: "removed",
            track: { title: "Saved title", source: "local" },
        });
    });

    it.each([
        ["ACTIVE", "available", true],
        ["OFFLINE", "peer_offline", false],
    ] as const)(
        "labels an entry from an %s peer as %s",
        (status, availability, online) => {
            expect(
                resolveContinuationItem(
                    saved({ streamSource: "peer" }),
                    catalog(peerRow(status)),
                    disconnected,
                ),
            ).toMatchObject({
                availability,
                track: {
                    source: "federated",
                    streamSource: "peer",
                    peer: { id: "peer", name: "Friend", online },
                },
            });
        },
    );

    it.each([
        ["tidal", { tidalTrackId: 7 }, connected, "available"],
        ["tidal", { tidalTrackId: 7 }, disconnected, "provider_unavailable"],
        ["tidal", {}, connected, "removed"],
        ["youtube", { youtubeVideoId: "v" }, connected, "available"],
        [
            "youtube",
            { youtubeVideoId: "v" },
            disconnected,
            "provider_unavailable",
        ],
        ["youtube", {}, connected, "removed"],
        ["youtube-direct", { youtubeVideoId: "v" }, disconnected, "available"],
    ] as const)(
        "resolves a %s entry %p",
        (streamSource, identity, providers, availability) => {
            const item = resolveContinuationItem(
                saved({ streamSource, ...identity }),
                new Map(),
                providers,
            );
            expect(item.availability).toBe(availability);
            expect(item.track).toMatchObject({
                source: streamSource === "tidal" ? "tidal" : "youtube",
                streamSource,
                ...identity,
            });
        },
    );
});
