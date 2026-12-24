import express, { type NextFunction } from "express";
import request from "supertest";

jest.mock("../../middleware/subsonicAuth", () => ({
    requireSubsonicAuth: (
        req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => {
        const id = req.get("x-listener") ?? "listener";
        req.user = { id, username: id, role: "user" };
        next();
    },
    subsonicRateLimiter: (
        _req: express.Request,
        _res: express.Response,
        next: NextFunction,
    ) => next(),
}));
jest.mock("../../workers/queues", () => ({ scanQueue: {} }));
jest.mock("../../services/audioStreaming", () => ({}));
jest.mock("../../config", () => ({
    config: { music: { musicPath: "/music", transcodeCachePath: "/cache" } },
}));

const mockRecordPlays = jest.fn();
jest.mock("../../services/playRecorder", () => ({
    recordSubsonicPlays: mockRecordPlays,
}));
const mockForward = jest.fn();
jest.mock("../../services/scrobbleForwarder", () => ({
    forwardTrackReferenceIsolated: mockForward,
}));

const mockPrisma = {
    $transaction: jest.fn(),
    podcastEpisode: { findUnique: jest.fn(), findMany: jest.fn() },
    podcastProgress: {
        findMany: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
    },
    bookmark: {
        findMany: jest.fn(),
        upsert: jest.fn(),
        deleteMany: jest.fn(),
    },
    track: { findMany: jest.fn(), findUnique: jest.fn() },
    playbackState: { findUnique: jest.fn(), upsert: jest.fn() },
    play: { groupBy: jest.fn() },
    likedTrack: { findMany: jest.fn() },
    trackRating: { findMany: jest.fn() },
};
jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));

import router from "../subsonic";

const app = express();
app.use("/rest", router);

type Stored = {
    currentTime: number;
    duration: number;
    isFinished: boolean;
    lastPlayedAt: Date;
};
let stored: Stored | null = null;

async function call(
    path: string,
    query: Record<string, string | string[]>,
    listener = "listener",
) {
    const response = await request(app)
        .get(`/rest/${path}`)
        .set("x-listener", listener)
        .query({ f: "json", ...query })
        .expect(200);
    return response.body["subsonic-response"];
}

/** Find the episode only for its subscriber, as the scoped query does. */
function findSubscribedEpisode({
    where,
}: {
    where: {
        id: string;
        podcast: { subscriptions: { some: { userId: string } } };
    };
}) {
    const subscribed =
        where.id === "ep" &&
        where.podcast.subscriptions.some.userId === "listener";
    const progress = stored ? [stored] : [];
    return Promise.resolve(subscribed ? { duration: 3_600, progress } : null);
}

const song = (id: string) => ({
    id,
    title: id,
    trackNo: 1,
    discNo: 1,
    duration: 180,
    fileSize: 1_700,
    mime: "audio/mpeg",
    filePath: `${id}.mp3`,
    album: {
        id: "album",
        title: "Album",
        year: null,
        coverUrl: null,
        location: "LIBRARY",
        genres: [],
        userGenres: [],
        artist: { id: "artist", name: "Artist" },
    },
});

beforeEach(() => {
    stored = null;
    mockPrisma.$transaction
        .mockReset()
        .mockImplementation((operation) => operation(mockPrisma));
    mockPrisma.podcastEpisode.findUnique
        .mockReset()
        .mockImplementation(findSubscribedEpisode);
    mockPrisma.podcastEpisode.findMany
        .mockReset()
        .mockImplementation(async ({ where }) =>
            where.podcast.subscriptions.some.userId === "listener"
                ? where.id.in
                      .filter((id: string) => id === "ep")
                      .map((id: string) => ({ id }))
                : [],
        );
    mockPrisma.podcastProgress.findMany
        .mockReset()
        .mockImplementation(async ({ where }) => {
            const open = stored && !stored.isFinished;
            return open && where.episodeId?.in.includes("ep")
                ? [{ episodeId: "ep" }]
                : [];
        });
    mockPrisma.podcastProgress.upsert.mockResolvedValue({ id: "row" });
    mockPrisma.podcastProgress.deleteMany.mockResolvedValue({ count: 1 });
    mockPrisma.bookmark.findMany.mockResolvedValue([]);
    mockPrisma.track.findUnique.mockResolvedValue({ id: "one" });
    mockPrisma.track.findMany.mockImplementation(async ({ where }) =>
        where.id.in
            .filter((id: string) => ["one", "two", "three"].includes(id))
            .map(song),
    );
    mockPrisma.playbackState.findUnique.mockResolvedValue(null);
    mockPrisma.play.groupBy.mockResolvedValue([]);
    mockPrisma.likedTrack.findMany.mockResolvedValue([]);
    mockPrisma.trackRating.findMany.mockResolvedValue([]);
});

function expectNoProgressChange() {
    expect(mockPrisma.podcastProgress.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.podcastProgress.deleteMany).not.toHaveBeenCalled();
}

describe("createBookmark for an episode", () => {
    it("saves the position for this listener", async () => {
        const body = await call("createBookmark", {
            id: "pe-ep",
            position: "12345",
        });
        expect(body.status).toBe("ok");
        const [{ where, create }] =
            mockPrisma.podcastProgress.upsert.mock.calls[0];
        expect(where).toEqual({
            userId_episodeId: { userId: "listener", episodeId: "ep" },
        });
        expect(create).toMatchObject({
            userId: "listener",
            episodeId: "ep",
            currentTime: 12.345,
            duration: 3_600,
            isFinished: false,
            lastPlayedAt: expect.any(Date),
        });
        expect(mockPrisma.bookmark.upsert).not.toHaveBeenCalled();
    });

    it("keeps an episode finished after a late save", async () => {
        stored = {
            currentTime: 3_600,
            duration: 3_600,
            isFinished: true,
            lastPlayedAt: new Date(),
        };
        const body = await call("createBookmark", {
            id: "pe-ep",
            position: "3500000",
        });
        expect(body.status).toBe("ok");
        expectNoProgressChange();
    });

    it("reads the progress again when the transaction conflicts", async () => {
        mockPrisma.$transaction.mockImplementationOnce(async (operation) => {
            await operation(mockPrisma);
            mockPrisma.podcastProgress.upsert.mockClear();
            stored = {
                currentTime: 3_600,
                duration: 3_600,
                isFinished: true,
                lastPlayedAt: new Date(),
            };
            throw Object.assign(new Error("conflict"), { code: "P2034" });
        });
        const body = await call("createBookmark", {
            id: "pe-ep",
            position: "3500000",
        });
        expect(body.status).toBe("ok");
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(2);
        expectNoProgressChange();
    });

    it.each(["-1", "12abc", "1.5", "2147483648", "1e3"])(
        "rejects the position %s",
        async (position) => {
            const body = await call("createBookmark", {
                id: "pe-ep",
                position,
            });
            expect(body.error).toEqual({
                code: 0,
                message: "Invalid bookmark position",
            });
            expect(mockPrisma.$transaction).not.toHaveBeenCalled();
        },
    );

    it("accepts the largest position and requires one", async () => {
        const largest = { id: "pe-ep", position: "2147483647" };
        expect((await call("createBookmark", largest)).status).toBe("ok");
        const missing = await call("createBookmark", { id: "pe-ep" });
        expect(missing.error.code).toBe(10);
    });

    it("hides a failed write behind a fixed message", async () => {
        mockPrisma.$transaction.mockRejectedValue(new Error("secret host"));
        const body = await call("createBookmark", {
            id: "pe-ep",
            position: "1",
        });
        expect(body.error).toEqual({
            code: 0,
            message: "Failed to save bookmark",
        });
    });

    it("still saves an unprefixed ID as a song", async () => {
        await call("createBookmark", { id: "one", position: "12abc" });
        expect(mockPrisma.bookmark.upsert).toHaveBeenCalledWith(
            expect.objectContaining({ update: { positionSeconds: 0.012 } }),
        );
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });
});

describe("deleteBookmark for an episode", () => {
    const at = (currentTime: number, lastPlayedAt: Date) => ({
        currentTime,
        duration: 3_600,
        isFinished: false,
        lastPlayedAt,
    });

    it("finishes an episode that reached its end", async () => {
        stored = at(3_500, new Date());
        expect((await call("deleteBookmark", { id: "pe-ep" })).status).toBe(
            "ok",
        );
        expect(
            mockPrisma.podcastProgress.upsert.mock.calls[0][0].update,
        ).toMatchObject({ currentTime: 3_600, isFinished: true });
        expect(mockPrisma.bookmark.deleteMany).not.toHaveBeenCalled();
    });

    it("clears a position in the middle", async () => {
        stored = at(600, new Date());
        await call("deleteBookmark", { id: "pe-ep" });
        expect(mockPrisma.podcastProgress.deleteMany).toHaveBeenCalledWith({
            where: { userId: "listener", episodeId: "ep" },
        });
        expect(mockPrisma.podcastProgress.upsert).not.toHaveBeenCalled();
    });

    it("succeeds without a saved position", async () => {
        expect((await call("deleteBookmark", { id: "pe-ep" })).status).toBe(
            "ok",
        );
        expectNoProgressChange();
    });
});

describe("episode access", () => {
    const requests: [string, Record<string, string>][] = [
        ["createBookmark", { position: "1000" }],
        ["deleteBookmark", {}],
        ["scrobble", {}],
    ];

    it.each(requests)(
        "answers not found from %s for unknown and foreign episodes",
        async (path, query) => {
            for (const [id, listener] of [
                ["pe-unknown", "listener"],
                ["pe-ep", "stranger"],
            ]) {
                const body = await call(path, { ...query, id }, listener);
                expect(body.error).toEqual({
                    code: 70,
                    message: "Episode not found",
                });
            }
            expectNoProgressChange();
        },
    );
});

describe("getBookmarks", () => {
    const show = {
        id: "show",
        title: "Show",
        author: null,
        imageUrl: null,
        localCoverPath: null,
    };
    const progressRow = (currentTime: number, lastPlayedAt: string) => ({
        currentTime,
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
        lastPlayedAt: new Date(lastPlayedAt),
        episode: {
            ...show,
            id: "ep",
            title: "Episode",
            description: "Text",
            duration: 3_600,
            publishedAt: new Date("2025-06-01T08:00:00.000Z"),
            createdAt: new Date("2025-06-02T09:00:00.000Z"),
            fileSize: 10,
            mimeType: "audio/mpeg",
            progress: [{ currentTime, isFinished: false }],
            podcast: show,
        },
    });

    it("merges episodes and songs by their last change", async () => {
        mockPrisma.bookmark.findMany.mockResolvedValue(
            [
                ["one", "2026-01-04T00:00:00.000Z"],
                ["two", "2026-01-02T00:00:00.000Z"],
            ].map(([id, updatedAt]) => ({
                positionSeconds: 5,
                updatedAt: new Date(updatedAt),
                track: song(id),
            })),
        );
        mockPrisma.podcastProgress.findMany.mockResolvedValue([
            progressRow(61.5, "2026-01-03T00:00:00.000Z"),
            progressRow(0.0001, "2026-01-02T12:00:00.000Z"),
        ]);
        const { bookmark } = (await call("getBookmarks", {})).bookmarks;
        expect(
            bookmark.map(({ entry }: { entry: { id: string } }) => entry.id),
        ).toEqual(["tr-one", "pe-ep", "tr-two"]);
        expect(bookmark[1]).toEqual({
            position: 61_500,
            username: "listener",
            comment: "",
            created: "2026-01-01T00:00:00.000Z",
            changed: "2026-01-03T00:00:00.000Z",
            entry: {
                id: "pe-ep",
                parent: "pc-show",
                isDir: false,
                isVideo: false,
                type: "podcast",
                title: "Episode",
                album: "Show",
                artist: "Show",
                created: "2025-06-02T09:00:00.000Z",
                year: 2025,
                duration: 3_600,
                size: 10,
                contentType: "audio/mpeg",
                suffix: "mp3",
                bookmarkPosition: 61_500,
            },
        });
    });

    it("reads only unfinished episodes of this listener's subscriptions", async () => {
        await call("getBookmarks", {});
        const query = mockPrisma.podcastProgress.findMany.mock.calls[0][0];
        expect(query.where).toEqual({
            userId: "listener",
            isFinished: false,
            currentTime: { gt: 0 },
            episode: {
                podcast: { subscriptions: { some: { userId: "listener" } } },
            },
        });
        expect(query.select.episode.select.progress.where).toEqual({
            userId: "listener",
        });
    });
});

describe("scrobble with episodes", () => {
    const nearEnd = () => ({
        currentTime: 3_500,
        duration: 3_600,
        isFinished: false,
        lastPlayedAt: new Date(),
    });

    it("finishes an episode without touching music history", async () => {
        stored = nearEnd();
        expect((await call("scrobble", { id: "pe-ep" })).status).toBe("ok");
        expect(
            mockPrisma.podcastProgress.upsert.mock.calls[0][0].update,
        ).toMatchObject({ currentTime: 3_600, isFinished: true });
        expect(mockRecordPlays).not.toHaveBeenCalled();
        expect(mockForward).not.toHaveBeenCalled();
    });

    it.each([
        ["no progress", null],
        ["a finished episode", { ...nearEnd(), isFinished: true }],
    ])("opens no transaction for %s", async (_label, progress) => {
        stored = progress;
        expect((await call("scrobble", { id: "pe-ep" })).status).toBe("ok");
        expect(mockPrisma.podcastProgress.findMany).toHaveBeenCalledTimes(1);
        expect(
            mockPrisma.podcastProgress.findMany.mock.calls[0][0].where,
        ).toEqual({
            userId: "listener",
            episodeId: { in: ["ep"] },
            isFinished: false,
        });
        expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("ignores a now-playing report", async () => {
        stored = nearEnd();
        const query = { id: "pe-ep", submission: "false" };
        expect((await call("scrobble", query)).status).toBe("ok");
        expectNoProgressChange();
        expect(mockForward).not.toHaveBeenCalled();
    });

    it("records a repeated episode once and keeps repeated songs", async () => {
        stored = nearEnd();
        await call("scrobble", {
            id: ["pe-ep", "tr-one", "pe-ep", "tr-one", "pe-ep"],
            submission: ["false", "true", "true", "true", "true"],
        });
        expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1);
        expect(mockPrisma.podcastProgress.upsert).toHaveBeenCalledTimes(1);
        expect(
            mockRecordPlays.mock.calls[0][1].map(
                ({ trackId }: { trackId: string }) => trackId,
            ),
        ).toEqual(["one", "one"]);
        expect(mockForward).toHaveBeenCalledTimes(2);
    });

    it("keeps each song with its own time and submission", async () => {
        stored = nearEnd();
        await call("scrobble", {
            id: ["tr-one", "pe-ep", "tr-two"],
            time: ["1700000001000", "1700000002000", "1700000003000"],
            submission: ["false", "true", "true"],
        });
        expect(mockRecordPlays).toHaveBeenCalledTimes(1);
        expect(mockRecordPlays).toHaveBeenCalledWith("listener", [
            { trackId: "two", playedAt: new Date(1_700_000_003_000) },
        ]);
        expect(
            mockForward.mock.calls.map(([event]) => [
                event.reference.id,
                event.kind,
                event.listenedAt.getTime(),
            ]),
        ).toEqual([
            ["one", "now_playing", 1_700_000_001_000],
            ["two", "scrobble", 1_700_000_003_000],
        ]);
        expect(mockPrisma.podcastProgress.upsert).toHaveBeenCalledTimes(1);
    });

    it.each([
        [["tr-one", "pe-unknown"], "Episode not found"],
        [["pe-ep", "tr-unknown"], "Song not found"],
        [["pe-ep", "al-album"], "Song not found"],
        [["tr-one", "pe-"], "Song not found"],
    ])("changes nothing when %j has a bad ID", async (id, message) => {
        stored = nearEnd();
        const body = await call("scrobble", { id });
        expect(body.error).toEqual({ code: 70, message });
        expectNoProgressChange();
        expect(mockRecordPlays).not.toHaveBeenCalled();
        expect(mockForward).not.toHaveBeenCalled();
    });
});

describe("play queues with episodes", () => {
    const savedState = (playbackType = "track") => ({
        playbackType,
        queue: [{ id: "tr-one" }, { id: "tr-two" }],
        currentIndex: 1,
        currentTime: 33.5,
    });

    function savedQueue() {
        const { update } = mockPrisma.playbackState.upsert.mock.calls[0][0];
        return {
            ids: update.queue.map(({ id }: { id: string }) => id),
            currentIndex: update.currentIndex,
            currentTime: update.currentTime,
            trackId: update.trackId,
        };
    }

    it.each([
        ["savePlayQueue", { current: "tr-two" }],
        ["savePlayQueue", { current: "3" }],
        ["savePlayQueueByIndex", { currentIndex: "3" }],
    ])("%s with %j keeps the current song", async (path, current) => {
        const body = await call(path, {
            id: ["pe-a", "tr-one", "pe-b", "tr-two", "tr-three"],
            position: "7000",
            ...current,
        });
        expect(body.status).toBe("ok");
        expect(savedQueue()).toEqual({
            ids: ["tr-one", "tr-two", "tr-three"],
            currentIndex: 1,
            currentTime: 7,
            trackId: "two",
        });
        expect(mockPrisma.podcastEpisode.findMany).not.toHaveBeenCalled();
    });

    it.each([
        ["savePlayQueue", { current: "pe-a" }],
        ["savePlayQueueByIndex", { currentIndex: "1" }],
    ])(
        "%s keeps the saved song when an episode is current",
        async (path, current) => {
            mockPrisma.playbackState.findUnique.mockResolvedValue(savedState());
            await call(path, {
                id: ["tr-one", "pe-a", "tr-three", "tr-two"],
                position: "900000",
                ...current,
            });
            expect(savedQueue()).toMatchObject({
                currentIndex: 2,
                currentTime: 33.5,
                trackId: "two",
            });
        },
    );

    it.each([
        [["tr-one", "pe-a", "tr-three"], 1, "three"],
        [["tr-three", "tr-one", "pe-a"], 1, "one"],
    ])(
        "moves on from an episode in %j when the saved song is gone",
        async (id, currentIndex, trackId) => {
            mockPrisma.playbackState.findUnique.mockResolvedValue(savedState());
            await call("savePlayQueue", {
                id,
                current: "pe-a",
                position: "900000",
            });
            expect(savedQueue()).toMatchObject({
                currentIndex,
                currentTime: 0,
                trackId,
            });
        },
    );

    it("never gives a song the position of a saved audiobook", async () => {
        mockPrisma.playbackState.findUnique.mockResolvedValue(
            savedState("audiobook"),
        );
        await call("savePlayQueue", {
            id: ["pe-a", "tr-one", "tr-two"],
            current: "pe-a",
        });
        expect(savedQueue()).toMatchObject({ currentIndex: 0, currentTime: 0 });
    });

    it("leaves the saved queue alone when every entry is an episode", async () => {
        for (const [path, current] of [
            ["savePlayQueue", {}],
            ["savePlayQueueByIndex", { currentIndex: "1" }],
        ] as const) {
            const id = ["pe-a", "pe-b"];
            expect((await call(path, { id, ...current })).status).toBe("ok");
        }
        expect(mockPrisma.playbackState.upsert).not.toHaveBeenCalled();
    });

    it.each([
        ["savePlayQueue", { id: ["pe-a", "tr-unknown"] }, 70],
        ["savePlayQueue", { id: ["tr-one", "pe-"] }, 70],
        ["savePlayQueue", { id: ["pe-a", "al-album"] }, 70],
        [
            "savePlayQueueByIndex",
            { id: ["tr-one", "pe-a"], currentIndex: "2" },
            10,
        ],
        ["savePlayQueueByIndex", { id: ["pe-a"] }, 10],
    ])("rejects %s with %j", async (path, query, code) => {
        const body = await call(path, query as Record<string, string[]>);
        expect(body.error.code).toBe(code);
        expect(mockPrisma.playbackState.upsert).not.toHaveBeenCalled();
    });

    it("still clears the queue with an empty list", async () => {
        expect((await call("savePlayQueue", {})).status).toBe("ok");
        expect(
            mockPrisma.playbackState.upsert.mock.calls[0][0].update.trackId,
        ).toBeNull();
    });
});

describe("endpoints that accept only songs", () => {
    it.each([
        ["star", { id: "pe-ep" }, "Invalid song, album, or artist ID"],
        ["setRating", { id: "pe-ep", rating: "5" }, "Song not found"],
        ["getSong", { id: "pe-ep" }, "Song not found"],
    ])("rejects an episode in %s", async (path, query, message) => {
        const body = await call(path, query);
        expect(body.error).toEqual({ code: 70, message });
    });
});
