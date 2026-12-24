const mockGet = jest.fn();
const mockPost = jest.fn();
const mockLog = jest.fn();

jest.mock("../../config", () => ({
    config: { ytmusicStreamer: { url: "http://localhost" } },
}));
jest.mock("axios", () => ({
    __esModule: true,
    default: { create: () => ({ get: mockGet, post: mockPost }) },
}));
jest.mock("../../utils/logger", () => {
    const logger = {
        warn: mockLog,
        error: mockLog,
        debug: mockLog,
        info: mockLog,
        child: () => logger,
    };
    return { logger };
});

import { ytMusicService } from "../youtubeMusic";

const VIDEO = "video-12345";
const MARKER = "private-fixture";
const now = Date.UTC(2026, 0, 1);
const info = {
    videoId: VIDEO,
    duration: 185.4,
    abr: 128.6,
    acodec: "mp4a.40.2",
    content_type: "m4a",
};
const listener = "listener";
const load = (signal?: AbortSignal) =>
    ytMusicService.getStreamInfo(listener, VIDEO, "low", signal);

function rejected(status: number, delay?: string) {
    return {
        config: { data: MARKER },
        response: { status, data: MARKER, headers: { "retry-after": delay } },
    };
}

beforeEach(() => {
    jest.useFakeTimers({ now });
    jest.spyOn(Math, "random").mockReturnValue(0.5);
    mockLog.mockClear();
    mockGet
        .mockReset()
        .mockResolvedValue({ data: { ...info, url: MARKER, expires_at: 123 } });
    mockPost.mockReset().mockResolvedValue({ data: { total: 0, results: [] } });
});
afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

it.each(["short", "video/12345", "video-123456"])(
    "rejects an invalid metadata ID %p before transport",
    async (id) => {
        await expect(
            ytMusicService.getStreamInfo(listener, id),
        ).rejects.toThrow("youtubeVideoId");
        expect(mockGet).not.toHaveBeenCalled();
    },
);

it("returns only the requested recording and display metadata", async () => {
    await expect(load()).resolves.toStrictEqual(info);
    expect(mockGet).toHaveBeenCalledWith("/stream/" + VIDEO, {
        params: { user_id: listener, quality: "low" },
        allowAbsoluteUrls: false,
        maxRedirects: 0,
        signal: expect.any(AbortSignal),
        timeout: 30000,
    });
    expect(jest.getTimerCount()).toBe(0);
});

it("handles unknown values using the extractor defaults", async () => {
    mockGet.mockResolvedValueOnce({
        data: { ...info, abr: null, duration: null, acodec: null },
    });
    await expect(load()).resolves.toEqual({
        ...info,
        abr: 0,
        duration: 0,
        acodec: "",
    });
});

it.each([
    { videoId: "video-54321" },
    { duration: -1 },
    { abr: Infinity },
    { acodec: { diagnostic: MARKER } },
    { content_type: [MARKER] },
    { abr: "128" },
])("discards invalid metadata %p without replay", async (patch) => {
    mockGet.mockResolvedValueOnce({ data: { ...info, ...patch } });
    await expect(load()).rejects.toThrow(
        "Invalid YouTube Music stream metadata",
    );
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
});

it("does not open an abandoned metadata request", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(load(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
    });
    expect(mockGet).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
});

it("signals active transport and drops any late reply", async () => {
    const controller = new AbortController();
    mockGet.mockImplementationOnce(async () => {
        controller.abort();
        return { data: info };
    });
    await expect(load(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
    });
    expect(mockGet.mock.calls[0][1].signal.aborted).toBe(true);
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
});

it("clears a pending retry immediately on abort", async () => {
    const controller = new AbortController();
    mockGet.mockRejectedValueOnce(rejected(503, "2"));
    const started = load(controller.signal).catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(10);
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    expect(jest.getTimerCount()).toBe(0);
    await expect(started).resolves.toMatchObject({ name: "AbortError" });
    await jest.advanceTimersByTimeAsync(3000);
    expect(mockGet).toHaveBeenCalledTimes(1);
});

it.each(["2", new Date(now + 2000).toUTCString()])(
    "waits for the full Retry-After value %s",
    async (header) => {
        mockGet.mockRejectedValueOnce(rejected(429, header));
        const started = load();
        await jest.advanceTimersByTimeAsync(1999);
        expect(mockGet).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await expect(started).resolves.toMatchObject(info);
        expect(mockGet).toHaveBeenCalledTimes(2);
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(VIDEO);
        expect(jest.getTimerCount()).toBe(0);
    },
);

it.each([
    "300",
    "9999999999999999999999999",
    new Date(now + 300000).toUTCString(),
])("stops if the requested delay exceeds the deadline %s", async (header) => {
    mockGet.mockRejectedValueOnce(rejected(429, header));
    const pending = load().catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(10);
    expect(jest.getTimerCount()).toBe(0);
    const result = await pending;
    expect(result).toMatchObject({ response: { status: 429 } });
    expect(JSON.stringify(result)).not.toContain(MARKER);
    expect(mockGet).toHaveBeenCalledTimes(1);
});

it.each(["1.5", "2s", "-3"])(
    "uses jittered backoff for an invalid delay %s",
    async (header) => {
        mockPost.mockRejectedValueOnce(rejected(500, header));
        const pending = ytMusicService.search(listener, MARKER);
        await jest.advanceTimersByTimeAsync(999);
        expect(mockPost).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect(mockPost).toHaveBeenCalledTimes(2);
        await expect(pending).resolves.toEqual({ results: [], total: 0 });
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
    },
);

it("strips the URL, client request and sidecar error after four attempts", async () => {
    mockGet.mockRejectedValue(rejected(503));
    const pending = load().catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(7100);
    const failure = await pending;
    expect(mockGet).toHaveBeenCalledTimes(4);
    expect(failure).toMatchObject({ response: { status: 503 } });
    expect(JSON.stringify([failure, mockLog.mock.calls])).not.toContain(MARKER);
    expect(jest.getTimerCount()).toBe(0);
});

it.each([400, 401, 403, 404, 451])(
    "passes status %i without including provider details or retrying",
    async (status) => {
        mockGet.mockRejectedValueOnce(rejected(status));
        const failure = await load().catch((error: unknown) => error);
        expect(failure).toMatchObject({ response: { status } });
        expect(JSON.stringify(failure)).not.toContain(MARKER);
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    },
);

it("ends a stalled metadata call within the existing four attempts and backoff budget", async () => {
    mockGet.mockImplementationOnce(
        async (_path: string, config: { signal?: AbortSignal }) => {
            if (!config.signal) return { data: info };
            return new Promise((_resolve, reject) => {
                config.signal?.addEventListener(
                    "abort",
                    () => reject(new Error(MARKER)),
                    { once: true },
                );
            });
        },
    );
    const pending = load().catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(128750);
    const failure = await pending;
    expect(failure).toMatchObject({ response: { status: 504 } });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0][1].signal.aborted).toBe(true);
    expect(JSON.stringify(failure)).not.toContain(MARKER);
    expect(jest.getTimerCount()).toBe(0);
});

it("never starts a retry which cannot fit within the remaining time", async () => {
    mockGet.mockRejectedValue(rejected(503, "80"));
    const pending = load().catch((error: unknown) => error);
    await jest.advanceTimersByTimeAsync(80001);
    expect(jest.getTimerCount()).toBe(0);
    await expect(pending).resolves.toMatchObject({ response: { status: 503 } });
    expect(mockGet).toHaveBeenCalledTimes(2);
});

it("keeps one-minute batch attempts on the configured sidecar", async () => {
    mockPost.mockResolvedValueOnce({
        data: { results: [{ results: [], total: 0, error: null }] },
    });
    await ytMusicService.searchBatch(listener, [{ query: MARKER }]);
    expect(mockPost.mock.calls[0][2]).toEqual({
        params: { user_id: listener },
        signal: expect.any(AbortSignal),
        timeout: 60000,
        maxRedirects: 0,
        allowAbsoluteUrls: false,
    });
    expect(jest.getTimerCount()).toBe(0);
});

const tracks = Array.from({ length: 50 }, (_, i) => ({
    artist: "Artist",
    title: "Track " + i,
    albumTitle: "Album",
}));
const matchAlbum = () => ytMusicService.findMatchesForAlbum(listener, tracks);

it("rejects a batch above the sidecar maximum before search", async () => {
    await expect(
        ytMusicService.findMatchesForAlbum(listener, [...tracks, tracks[0]]),
    ).rejects.toThrow("50");
    expect(mockPost).not.toHaveBeenCalled();
});

it("skips an empty album", async () => {
    await expect(
        ytMusicService.findMatchesForAlbum(listener, []),
    ).resolves.toEqual([]);
    expect(mockPost).not.toHaveBeenCalled();
});
const matchTrack = () =>
    ytMusicService.findMatchForTrack(listener, MARKER, "Title", "Album");
const expectedEmpty = tracks.map(() => null);

it.each([429, 503, 401, 403])(
    "stops an album when a %i pause does not fit",
    async (status) => {
        mockPost.mockRejectedValue(rejected(status, "300"));
        await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(mockPost.mock.calls[0][0]).toBe("/search/batch");
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
    },
);

it.each([429, 503, 401, 403])(
    "honors %i retry guidance even on the fourth attempt",
    async (status) => {
        mockPost
            .mockRejectedValueOnce(rejected(500))
            .mockRejectedValueOnce(rejected(500))
            .mockRejectedValueOnce(rejected(500))
            .mockRejectedValue(rejected(status, "300"));
        const pending = matchAlbum();
        await jest.advanceTimersByTimeAsync(7000);
        await expect(pending).resolves.toEqual(expectedEmpty);
        expect(mockPost).toHaveBeenCalledTimes(4);
        expect(jest.getTimerCount()).toBe(0);
    },
);

it.each([429, 503, 401, 403])(
    "does not start a second search tier after %i",
    async (status) => {
        mockPost.mockRejectedValue(rejected(status, "300"));
        await expect(matchTrack()).resolves.toBeNull();
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
    },
);
it("stops a hung 50-track album within 4 calls and 377500 ms even without transport timeouts", async () => {
    mockPost.mockImplementation(
        (_url, _body, { signal }) =>
            new Promise((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), {
                    once: true,
                });
            }),
    );
    const pending = matchAlbum();
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toEqual(expectedEmpty);
    expect(mockPost).toHaveBeenCalledTimes(4);
    expect(Date.now() - now).toBeLessThanOrEqual(377500);
    expect(jest.getTimerCount()).toBe(0);
});

it("stops a 50-track album after 4 transport timeouts within 90000 ms", async () => {
    mockPost.mockImplementation(
        (_url, _body, { timeout }) =>
            new Promise((_resolve, reject) => {
                setTimeout(() => reject({ code: "ECONNABORTED" }), timeout);
            }),
    );
    const pending = matchAlbum();
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toEqual(expectedEmpty);
    expect(mockPost).toHaveBeenCalledTimes(4);
    expect(Date.now() - now).toBe(90000);
});

it.each(["ECONNRESET", "ECONNREFUSED"])(
    "bounds album fallback on %s and preserves completed matches",
    async (code) => {
        mockPost.mockImplementation(async (path, body) => {
            if (path === "/search/batch") throw rejected(500);
            if (body.query === "Artist Track 1")
                return {
                    data: {
                        results: [
                            {
                                videoId: VIDEO,
                                artist: "Artist",
                                title: "Track 1",
                                duration: 120,
                            },
                        ],
                    },
                };
            throw { code };
        });
        const pending = matchAlbum();
        await jest.runAllTimersAsync();
        const expected: unknown[] = [...expectedEmpty];
        expected[1] = {
            title: "Track 1",
            artist: "Artist",
            videoId: VIDEO,
            duration: 120,
        };
        await expect(pending).resolves.toEqual(expected);
        expect(mockPost.mock.calls.length).toBeLessThanOrEqual(39);
    },
);

it.each(["ECONNRESET", "ECONNREFUSED", "404"])(
    "measures 50 tracks after batch 500 with %s",
    async (code) => {
        mockPost.mockImplementation(async (path) => {
            if (path === "/search/batch") throw rejected(500);
            if (code === "404") throw rejected(404);
            throw { code };
        });
        const pending = matchAlbum();
        await jest.runAllTimersAsync();
        await expect(pending).resolves.toEqual(expectedEmpty);
        if (code === "404") expect(mockPost).toHaveBeenCalledTimes(154);
        else expect(mockPost.mock.calls.length).toBeLessThanOrEqual(38);
    },
);

it("bounds 50 tracks on repeated 500s to 38 calls and 28000 ms with midpoint jitter", async () => {
    mockPost.mockRejectedValue(rejected(500));
    const pending = matchAlbum();
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toEqual(expectedEmpty);
    // The first exhausted worker cancels the two sibling backoffs.
    expect(mockPost).toHaveBeenCalledTimes(38);
    expect(Date.now() - now).toBe(28000);
});

it("stops after a single track timeout on tier one", async () => {
    mockPost.mockRejectedValue({ code: "ECONNABORTED" });
    const pending = matchTrack();
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
});

it("does not retry a timed-out stream info read", async () => {
    mockGet.mockRejectedValueOnce({ code: "ECONNABORTED" });
    const pending = load().catch((error) => error);
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ response: { status: 504 } });
    expect(mockGet).toHaveBeenCalledTimes(1);
});

it("bounds individual fallback and stops starting work when one search asks for a long pause", async () => {
    mockPost
        .mockRejectedValueOnce(rejected(400))
        .mockRejectedValue(rejected(429, "300"));
    await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
    expect(
        mockPost.mock.calls.filter(([path]) => path === "/search"),
    ).toHaveLength(3);
    expect(jest.getTimerCount()).toBe(0);
});

it("retains the unfiltered fallback on an ordinary 400", async () => {
    const song = {
        videoId: VIDEO,
        artist: MARKER,
        title: "Title",
        duration: 200,
    };
    mockPost
        .mockRejectedValueOnce(rejected(400))
        .mockResolvedValueOnce({ data: { results: [song], total: 1 } });
    await expect(matchTrack()).resolves.toEqual({
        videoId: VIDEO,
        title: "Title",
        artist: "private-fixture",
        duration: 200,
    });
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[0][1].filter).toBe("songs");
    expect(mockPost.mock.calls[1][1].filter).toBeUndefined();
});

it("keeps the matching title out of diagnostics when all tiers fail", async () => {
    mockPost.mockRejectedValue(rejected(400));
    await expect(matchTrack()).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
});

it.each(["ECONNREFUSED", "EAI_AGAIN", "ERR_CANCELED"])(
    "does not issue individual searches after transport failure %s",
    async (code) => {
        mockPost.mockRejectedValue({ code, config: { data: MARKER } });
        await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
    },
);
it("keeps resolved tracks when a later batch receives a long pause", async () => {
    const first = {
        videoId: VIDEO,
        title: "Track 0",
        artist: "Artist",
        duration: 124,
    };
    mockPost
        .mockResolvedValueOnce({
            data: {
                results: [
                    { results: [first], total: 1, error: null },
                    { results: [], total: 0, error: null },
                ],
            },
        })
        .mockRejectedValue(rejected(429, "300"));
    await expect(
        ytMusicService.findMatchesForAlbum(listener, tracks.slice(0, 2)),
    ).resolves.toEqual([
        { videoId: VIDEO, title: "Track 0", artist: "Artist", duration: 124 },
        null,
    ]);
    expect(mockPost).toHaveBeenCalledTimes(2);
});

it("cancels sibling requests after a terminal response with work still pending", async () => {
    const pendingSignals: AbortSignal[] = [];
    mockPost
        .mockRejectedValueOnce(rejected(400))
        .mockRejectedValueOnce(rejected(429, "300"))
        .mockImplementation(
            (
                _path: string,
                _body: unknown,
                options: { signal: AbortSignal },
            ) => {
                pendingSignals.push(options.signal);
                return new Promise((_resolve, reject) => {
                    options.signal.addEventListener(
                        "abort",
                        () => reject(new Error(MARKER)),
                        { once: true },
                    );
                });
            },
        );
    await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
    expect(pendingSignals.map((s) => s.aborted)).toEqual([true, true]);
    expect(jest.getTimerCount()).toBe(0);
});

it.each([
    {},
    { results: {} },
    { results: [null] },
    { results: [{ results: MARKER }] },
    {
        results: tracks.map(() => ({
            results: [{ videoId: VIDEO, title: { diagnostic: MARKER } }],
            total: 1,
            error: null,
        })),
    },
])(
    "never turns malformed batch data into provider requests %#",
    async (data) => {
        mockPost.mockResolvedValue({ data });
        await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
        expect(mockPost).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
    },
);

it.each([
    {},
    { results: MARKER },
    { results: [{ videoId: VIDEO, title: { value: MARKER } }] },
    { results: [{ videoId: VIDEO, artist: { name: MARKER } }] },
])("stops after malformed single-track results %#", async (data) => {
    mockPost.mockResolvedValue({ data });
    await expect(matchTrack()).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
});

it("does not request new searches on a locally rejected response", async () => {
    const fail = jest
        .spyOn(ytMusicService, "searchBatch")
        .mockRejectedValueOnce(new Error(MARKER));
    await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(mockPost).not.toHaveBeenCalled();
    expect(JSON.stringify(mockLog.mock.calls)).not.toContain(MARKER);
});

it("preserves empty search tiers", async () => {
    await expect(matchTrack()).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(3);
});

it("rejects missing batch positions before matching", async () => {
    mockPost.mockResolvedValueOnce({
        data: { results: [{ results: [], total: 0, error: null }] },
    });
    await expect(matchAlbum()).resolves.toEqual(expectedEmpty);
    expect(mockPost).toHaveBeenCalledTimes(1);
});
it("does not retry a local error on the single track path", async () => {
    const search = jest
        .spyOn(ytMusicService, "search")
        .mockRejectedValue(new Error(MARKER));
    await expect(matchTrack()).resolves.toBeNull();
    expect(search).toHaveBeenCalledTimes(1);
});
it.each([null, {}, { results: [null] }])(
    "rejects an invalid catalog reply without retry %#",
    async (data) => {
        mockPost.mockResolvedValueOnce({ data });
        await expect(ytMusicService.search(listener, MARKER)).rejects.toThrow(
            "YouTube Music lookup stopped",
        );
        expect(mockPost).toHaveBeenCalledTimes(1);
    },
);

it("rejects extra batch positions before matching", async () => {
    const row = { results: [], total: 0, error: null };
    mockPost.mockResolvedValueOnce({ data: { results: [row, row] } });
    await expect(
        ytMusicService.findMatchesForAlbum(listener, [tracks[0]]),
    ).resolves.toEqual([null]);
    expect(mockPost).toHaveBeenCalledTimes(1);
});

it.each([400, 404, 405])(
    "uses individual requests only for recoverable batch response %i",
    async (status) => {
        mockPost.mockRejectedValueOnce(rejected(status)).mockResolvedValueOnce({
            data: {
                results: [{ ...tracks[0], videoId: VIDEO, duration: 215 }],
                total: 1,
            },
        });
        await expect(
            ytMusicService.findMatchesForAlbum(listener, [tracks[0]]),
        ).resolves.toEqual([
            {
                title: "Track 0",
                artist: "Artist",
                videoId: VIDEO,
                duration: 215,
            },
        ]);
        expect(mockPost.mock.calls.map(([path]) => path)).toEqual([
            "/search/batch",
            "/search",
        ]);
    },
);

it.each([500, 504])(
    "uses the unfiltered query after four filtered HTTP %i responses",
    async (status) => {
        const song = {
            videoId: VIDEO,
            artist: MARKER,
            title: "Title",
            duration: 200,
        };
        mockPost.mockImplementation(async (_path, body) => {
            if (body.filter) throw rejected(status);
            return { data: { results: [song], total: 1 } };
        });
        const pending = matchTrack();
        await jest.advanceTimersByTimeAsync(7000);
        await expect(pending).resolves.toMatchObject({ videoId: VIDEO });
        expect(mockPost).toHaveBeenCalledTimes(5);
        expect(mockPost.mock.calls[4][1]).toEqual({
            query: MARKER + " Title",
            filter: undefined,
        });
    },
);

it("fills all 50 positions individually after a first batch 500", async () => {
    mockPost.mockImplementation(async (path, body) => {
        if (path === "/search/batch") throw rejected(500);
        const title = body.query.slice("Artist ".length);
        return {
            data: {
                results: [
                    { videoId: VIDEO, artist: "Artist", title, duration: 120 },
                ],
            },
        };
    });
    const pending = matchAlbum();
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toEqual(
        tracks.map(({ title }) => ({
            title,
            artist: "Artist",
            videoId: VIDEO,
            duration: 120,
        })),
    );
    expect(mockPost).toHaveBeenCalledTimes(54);
});

it("keeps gaps without individual calls after a second batch 500", async () => {
    const first = {
        videoId: VIDEO,
        artist: "Artist",
        title: "Track 0",
        duration: 120,
    };
    mockPost
        .mockResolvedValueOnce({
            data: { results: [{ results: [first] }, { results: [] }] },
        })
        .mockRejectedValue(rejected(500));
    const pending = ytMusicService.findMatchesForAlbum(
        listener,
        tracks.slice(0, 2),
    );
    await jest.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject([{ videoId: VIDEO }, null]);
    expect(mockPost).toHaveBeenCalledTimes(5);
    expect(
        mockPost.mock.calls.every(([path]) => path === "/search/batch"),
    ).toBe(true);
});

it("continues single-track tiers after a transport failure", async () => {
    mockPost.mockRejectedValueOnce({ code: "ECONNREFUSED" });
    await expect(matchTrack()).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(3);
});

it("stops single-track tiers on cancellation", async () => {
    mockPost.mockRejectedValueOnce({ code: "ERR_CANCELED" });
    await expect(matchTrack()).resolves.toBeNull();
    expect(mockPost).toHaveBeenCalledTimes(1);
});
