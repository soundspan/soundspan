const mockGet = jest.fn();
jest.mock("../../config", () => ({
    config: { ytmusicStreamer: { url: "http://localhost" } },
}));
jest.mock("axios", () => ({
    __esModule: true,
    default: { create: () => ({ get: mockGet }) },
}));

import { ytMusicService as catalog } from "../youtubeMusic";

const videoId = "video-12345";
const opaque = "abc+%25=?#";
const privateField = "private-fixture";
const thumb = { url: "https://example.test/image", width: 300, height: 300 };
const song = {
    videoId,
    title: "Title",
    artist: "Artist",
    thumbnails: [thumb],
    duration: 92,
    viewCount: "1000",
    isOwner: false,
};
const track = {
    videoId,
    title: "First",
    artist: "Artist",
    artists: ["Artist"],
    trackNumber: 1,
    duration: "1:32",
    duration_seconds: 92,
    isExplicit: false,
    likeStatus: "LIKE",
};
const album = {
    browseId: opaque,
    artist: "Artist",
    artists: ["Artist"],
    title: "Album",
    year: "2024",
    trackCount: null,
    duration: null,
    type: "Album",
    thumbnails: [thumb],
    coverUrl: thumb.url,
    tracks: [track, { ...track, videoId: null, duration_seconds: null }],
    description: null,
};
const artist = {
    channelId: opaque,
    name: "Name",
    description: null,
    thumbnails: [thumb],
    subscribers: "1.2M",
    songs: [
        {
            videoId,
            title: "First",
            artist: "Name",
            album: null,
            duration: "1:32",
        },
    ],
    albums: [
        {
            browseId: opaque,
            title: "Album",
            thumbnails: [],
            type: "Album",
            year: null,
        },
    ],
};

beforeEach(() => {
    mockGet.mockReset();
});

it("rejects an already closed lookup before transport", async () => {
    const signal = AbortSignal.abort(new Error(privateField));
    const failure = await catalog
        .getAlbum("u", opaque, signal)
        .catch((err: unknown) => err);
    expect(failure).toMatchObject({ name: "AbortError" });
    expect(String(failure)).not.toContain(privateField);
    expect(mockGet).not.toHaveBeenCalled();
});

it("retires an in-flight lookup even if the transport returns a result", async () => {
    const stop = new AbortController();
    mockGet.mockImplementationOnce(async (_path, options) => {
        stop.abort();
        expect(options.signal?.aborted).toBe(true);
        return { data: song };
    });
    await expect(
        catalog.getSong("u", videoId, stop.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(mockGet.mock.calls[0][1].signal?.aborted).toBe(true);
});

it.each(["ETIMEDOUT", "ECONNABORTED"])(
    "distinguishes a %s timeout from a caller abort",
    async (code) => {
        mockGet.mockRejectedValueOnce({ code, message: privateField });
        const failure = await catalog
            .getArtist("u", opaque)
            .catch((err: unknown) => err);
        expect(failure).toMatchObject({ response: { status: 504 } });
        expect(String(failure)).not.toContain(privateField);
    },
);

it("rejects a reply past the absolute deadline as a timeout", async () => {
    const stop = new AbortController();
    const clock = jest
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(stop.signal);
    try {
        mockGet.mockImplementationOnce(async () => {
            stop.abort();
            return { data: album };
        });
        await expect(catalog.getAlbum("u", opaque)).rejects.toMatchObject({
            response: { status: 504 },
        });
        expect(clock).toHaveBeenCalledWith(30_000);
    } finally {
        clock.mockRestore();
    }
});

it("skips automatic retry on a connection reset", async () => {
    mockGet.mockRejectedValueOnce({
        code: "ECONNRESET",
        message: privateField,
    });
    const failure = await catalog
        .getArtist("u", opaque)
        .catch((err: unknown) => err);
    expect(failure).toMatchObject({ name: "YouTubeReadStopped" });
    expect(failure).not.toHaveProperty("response.status");
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(String(failure)).not.toContain(privateField);
});

it("does not retry or expose an overload reply", async () => {
    mockGet.mockRejectedValueOnce({
        response: { status: 503, data: privateField },
    });
    const failure = await catalog
        .getArtist("u", opaque)
        .catch((e: unknown) => e);
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ response: { status: 503 } });
    expect(JSON.stringify(failure)).not.toContain(privateField);
});

it.each([
    [
        "album",
        album,
        "/album/abc%2B%2525%3D%3F%23",
        () => catalog.getAlbum("u", opaque),
    ],
    [
        "artist",
        artist,
        "/artist/abc%2B%2525%3D%3F%23",
        () => catalog.getArtist("u", opaque),
    ],
    ["song", song, "/song/" + videoId, () => catalog.getSong("u", videoId)],
] as const)(
    "loads one %s with the requested identity",
    async (_kind, data, path, load) => {
        mockGet.mockResolvedValueOnce({
            data: { ...data, debug: privateField },
        });
        await expect(load()).resolves.toStrictEqual(data);
        expect(mockGet).toHaveBeenCalledTimes(1);
        expect(mockGet).toHaveBeenCalledWith(path, {
            params: { user_id: "u" },
            timeout: 30000,
            maxContentLength: 8 * 1024 * 1024,
            signal: expect.any(AbortSignal),
            maxRedirects: 0,
            allowAbsoluteUrls: false,
        });
    },
);

it("only keeps the fields the sidecar supplies for a track and thumbnail", async () => {
    const tracks = album.tracks.map((row) => ({ ...row, debug: privateField }));
    const thumbnails = [{ ...thumb, extra: privateField }];
    mockGet.mockResolvedValueOnce({ data: { ...album, tracks, thumbnails } });
    await expect(catalog.getAlbum("__public__", opaque)).resolves.toStrictEqual(
        album,
    );
    expect(mockGet.mock.calls[0][1].params).toEqual({ user_id: "__public__" });
});

it.each([
    "",
    " ",
    " x",
    "x ",
    ".",
    "..",
    "x/y",
    "x\\y",
    "a\tb",
    "a\u0000b",
    "\ud800",
])(
    "rejects invalid catalog segments before any request (case %#)",
    async (id) => {
        await expect(catalog.getAlbum("u", id)).rejects.toThrow("Invalid");
        await expect(catalog.getArtist("u", id)).rejects.toThrow("Invalid");
        expect(mockGet).not.toHaveBeenCalled();
    },
);

it.each(["short", "video-1234/", "video-1234 ", "video-123456"])(
    "requires a video ID for song details (case %#)",
    async (id) => {
        await expect(catalog.getSong("u", id)).rejects.toThrow();
        expect(mockGet).not.toHaveBeenCalled();
    },
);

it.each([
    [() => catalog.getSong("u", videoId), { ...song, videoId: "video-12346" }],
    [() => catalog.getAlbum("u", opaque), { ...album, browseId: "elsewhere" }],
    [
        () => catalog.getArtist("u", opaque),
        { ...artist, channelId: "elsewhere" },
    ],
    [() => catalog.getSong("u", videoId), { ...song, duration: -1 }],
    [() => catalog.getSong("u", videoId), { ...song, isOwner: "false" }],
    [
        () => catalog.getSong("u", videoId),
        { ...song, thumbnails: [{ url: {} }] },
    ],
    [
        () => catalog.getAlbum("u", opaque),
        { ...album, tracks: [{ ...track, artists: [{}] }] },
    ],
    [() => catalog.getArtist("u", opaque), { ...artist, albums: {} }],
    [() => catalog.getArtist("u", opaque), { ...artist, songs: [null] }],
    [() => catalog.getAlbum("u", opaque), null],
] as const)(
    "discards malformed or unrelated metadata (case %#)",
    async (load, data) => {
        mockGet.mockResolvedValueOnce({ data });
        await expect(load()).rejects.toThrow("Invalid YouTube Music");
    },
);

it("returns only failure status and makes one attempt", async () => {
    mockGet.mockRejectedValueOnce({
        config: { params: privateField },
        response: { status: 401, data: privateField },
    });
    const result = await catalog.getAlbum("u", opaque).catch((e: unknown) => e);
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({ response: { status: 401 } });
    expect(JSON.stringify(result)).not.toContain(privateField);
    expect(mockGet).toHaveBeenCalledTimes(1);
});
