import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * The audio files in fixtures/lyrics come from FFmpeg, with tags from mutagen:
 * - plain-uslt.mp3: an unsynchronized ID3 lyrics frame
 * - synced-sylt.mp3: a synchronized ID3 lyrics frame, with a line break at the
 *   start of the second entry, as the ID3 specification allows
 * - frame-times-sylt.mp3: the same frame type with times in MPEG frames
 * - synced-lrc.flac: LRC text in the LYRICS comment
 * - empty-times-lrc.flac: LRC text whose time tags have no words
 * - trailing-times-uslt.mp3: an unsynchronized frame with times after the words
 * - chords-sylt.mp3: a synchronized frame that holds chords, not words
 * - untagged.mp3: a title, but no lyrics
 */
const FIXTURES = path.join(__dirname, "fixtures/lyrics");
const DAY_MS = 24 * 60 * 60 * 1000;
const PAUSE_KEY = "lyrics:lrclib:backoff_until";
const NO_LYRICS = {
    syncedLyrics: null,
    plainLyrics: null,
    source: "none",
    synced: false,
};

interface StoredLyrics {
    trackId: string;
    syncedLyrics: string | null;
    plainLyrics: string | null;
    source: string;
    updatedAt: Date;
}

const storedLyrics = new Map<string, StoredLyrics>();
const tracks = new Map<string, Record<string, unknown>>();
const redisValues = new Map<string, string>();

const mockConfig = { music: { musicPath: "" } };
const mockAxiosGet = jest.fn();
const mockRedisSetEx = jest.fn();
const mockPrisma = {
    trackLyrics: {
        findUnique: async ({ where }: { where: { trackId: string } }) =>
            storedLyrics.get(where.trackId) ?? null,
        upsert: async ({ create }: { create: StoredLyrics }) => {
            storedLyrics.set(create.trackId, {
                ...create,
                updatedAt: new Date(),
            });
        },
    },
    track: {
        findUnique: async ({ where }: { where: { id: string } }) =>
            tracks.get(where.id) ?? null,
    },
};

jest.mock("axios", () => ({
    __esModule: true,
    default: { get: mockAxiosGet },
}));
jest.mock("../../config", () => ({ config: mockConfig }));
jest.mock("../../utils/db", () => ({ prisma: mockPrisma }));
jest.mock("../../utils/redis", () => ({
    redisClient: {
        get: async (key: string) => redisValues.get(key) ?? null,
        setEx: mockRedisSetEx,
    },
}));
jest.mock("../../utils/logger", () => ({
    logger: {
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
    },
}));

type GetLyrics = typeof import("../lyrics").getLyrics;

function addTrack(id: string, overrides: Record<string, unknown> = {}): void {
    tracks.set(id, {
        id,
        origin: "LOCAL",
        filePath: null,
        title: "Song",
        displayTitle: null,
        duration: null,
        album: { title: "Album", artist: { name: "Artist" } },
        ...overrides,
    });
}

function storeMiss(trackId: string, ageMs: number): Date {
    const updatedAt = new Date(Date.now() - ageMs);
    storedLyrics.set(trackId, {
        trackId,
        syncedLyrics: null,
        plainLyrics: null,
        source: "none",
        updatedAt,
    });
    return updatedAt;
}

function httpError(status: number, headers: Record<string, string> = {}) {
    return Object.assign(new Error(`HTTP ${status}`), {
        response: { status, headers },
    });
}

function answerWithLyrics(plainLyrics = "From LRCLIB"): void {
    mockAxiosGet.mockResolvedValue({
        data: [{ trackName: "Song", artistName: "Artist", plainLyrics }],
    });
}

let getLyrics: GetLyrics;

beforeEach(async () => {
    storedLyrics.clear();
    tracks.clear();
    redisValues.clear();
    mockAxiosGet.mockReset().mockResolvedValue({ data: [] });
    mockRedisSetEx
        .mockReset()
        .mockImplementation(
            async (key: string, _ttlSeconds: number, value: string) => {
                redisValues.set(key, value);
            },
        );
    // The request queue and the local pause are module state.
    jest.resetModules();
    ({ getLyrics } = await import("../lyrics"));
});

describe("lyrics in music files", () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "soundspan-lyrics-"));
        mockConfig.music.musicPath = path.join(root, "music");
        fs.mkdirSync(path.join(root, "music/Artist"), { recursive: true });
    });

    afterEach(() => {
        fs.rmSync(root, { recursive: true, force: true });
    });

    /** Adds a track with the path that the scanner stores. */
    function addFileTrack(fixture: string, id = "track"): void {
        const filePath = `Artist/${fixture}`;
        fs.copyFileSync(
            path.join(FIXTURES, fixture),
            path.join(root, "music", filePath),
        );
        addTrack(id, { filePath });
    }

    it("reads plain lyrics through the stored relative path", async () => {
        addFileTrack("plain-uslt.mp3");

        const expected = {
            syncedLyrics: null,
            plainLyrics: "First plain line\nSecond plain line",
            source: "embedded",
        };
        await expect(getLyrics("track")).resolves.toEqual({
            ...expected,
            synced: false,
        });
        expect(storedLyrics.get("track")).toMatchObject(expected);
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it.each(["synced-sylt.mp3", "synced-lrc.flac"])(
        "reads synced lyrics from %s with one time tag and text on each line",
        async (fixture) => {
            addFileTrack(fixture);

            const expected = {
                syncedLyrics:
                    "[00:01.230]First synced line\n[00:04.560]Second synced line",
                plainLyrics: "First synced line\nSecond synced line",
                source: "embedded",
            };
            await expect(getLyrics("track")).resolves.toEqual({
                ...expected,
                synced: true,
            });
            expect(storedLyrics.get("track")).toMatchObject(expected);
            expect(mockAxiosGet).not.toHaveBeenCalled();
        },
    );

    it("reads the words as plain lyrics when their times are not in milliseconds", async () => {
        addFileTrack("frame-times-sylt.mp3");

        await expect(getLyrics("track")).resolves.toEqual({
            syncedLyrics: null,
            plainLyrics: "First frame line\nSecond frame line",
            source: "embedded",
            synced: false,
        });
    });

    it("reads plain lyrics when no time tag has words", async () => {
        addFileTrack("empty-times-lrc.flac");

        await expect(getLyrics("track")).resolves.toEqual({
            syncedLyrics: null,
            plainLyrics: "First line\nSecond line",
            source: "embedded",
            synced: false,
        });
    });

    it("keeps text with times after the words as plain lyrics", async () => {
        addFileTrack("trailing-times-uslt.mp3");

        await expect(getLyrics("track")).resolves.toEqual({
            syncedLyrics: null,
            plainLyrics: "First line [00:01.00]\nSecond line [00:02.00]",
            source: "embedded",
            synced: false,
        });
    });

    it("does not show chords as lyrics", async () => {
        addFileTrack("chords-sylt.mp3");
        answerWithLyrics();

        await expect(getLyrics("track")).resolves.toMatchObject({
            source: "lrclib",
        });
    });

    it("finds lyrics in the file although a recent miss is stored", async () => {
        addFileTrack("plain-uslt.mp3");
        storeMiss("track", 1000);

        await expect(getLyrics("track")).resolves.toMatchObject({
            source: "embedded",
        });
        expect(storedLyrics.get("track")?.source).toBe("embedded");
        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("asks LRCLIB when the file has no lyrics", async () => {
        addFileTrack("untagged.mp3");
        answerWithLyrics();

        await expect(getLyrics("track")).resolves.toMatchObject({
            plainLyrics: "From LRCLIB",
            source: "lrclib",
        });
    });

    it("asks LRCLIB when the file is missing", async () => {
        addTrack("track", { filePath: "Artist/gone.mp3" });
        answerWithLyrics();

        await expect(getLyrics("track")).resolves.toMatchObject({
            source: "lrclib",
        });
    });

    it.each([
        ["a relative path", () => "../outside.mp3"],
        ["an absolute path", () => path.join(root, "outside.mp3")],
    ])("does not read %s outside the music folder", async (_name, filePath) => {
        fs.copyFileSync(
            path.join(FIXTURES, "plain-uslt.mp3"),
            path.join(root, "outside.mp3"),
        );
        addTrack("track", { filePath: filePath() });

        await expect(getLyrics("track")).resolves.toEqual(NO_LYRICS);
    });
});

describe("LRCLIB answers and failures", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        addTrack("track");
        addTrack("other");
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    /** Runs a lookup to its end, including the waits between requests. */
    async function view(...args: Parameters<GetLyrics>) {
        const result = getLyrics(...args);
        await jest.advanceTimersByTimeAsync(13_000);
        return result;
    }

    it("stores a miss after 404 and does not pause other songs", async () => {
        addTrack("track", { duration: 200 });
        mockAxiosGet.mockRejectedValue(httpError(404));

        await expect(view("track")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenCalledTimes(6);
        expect(storedLyrics.get("track")?.source).toBe("none");
        expect(redisValues.has(PAUSE_KEY)).toBe(false);
    });

    it.each([
        ["400, as for a long duration", 400],
        ["414, as for a long title", 414],
    ])("treats %s as an answer about the song", async (_name, status) => {
        addTrack("track", { duration: 4000 });
        mockAxiosGet.mockImplementation(async (url: string) => {
            if (url.endsWith("/get")) throw httpError(status);
            return { data: [] };
        });

        await expect(view("track")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenLastCalledWith(
            expect.stringContaining("/search"),
            expect.anything(),
        );
        expect(storedLyrics.get("track")?.source).toBe("none");
        expect(redisValues.has(PAUSE_KEY)).toBe(false);
    });

    it.each([
        ["429", httpError(429), 120],
        ["429 with Retry-After", httpError(429, { "retry-after": "60" }), 60],
        ["500", httpError(500), 30],
        ["403", httpError(403), 30],
        [
            "a request timeout",
            Object.assign(new Error("timeout"), { code: "ECONNABORTED" }),
            30,
        ],
    ])(
        "stores nothing after %s, pauses, and then looks again",
        async (_name, error, pauseSeconds) => {
            mockAxiosGet.mockRejectedValue(error);

            await expect(view("track")).resolves.toEqual(NO_LYRICS);
            expect(storedLyrics.size).toBe(0);
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);

            answerWithLyrics();
            await expect(getLyrics("track")).resolves.toEqual(NO_LYRICS);
            await expect(getLyrics("other")).resolves.toEqual(NO_LYRICS);
            expect(mockAxiosGet).toHaveBeenCalledTimes(1);
            expect(storedLyrics.size).toBe(0);

            await jest.advanceTimersByTimeAsync(pauseSeconds * 1000);
            await expect(view("track")).resolves.toMatchObject({
                plainLyrics: "From LRCLIB",
            });
            expect(storedLyrics.get("track")?.source).toBe("lrclib");
        },
    );

    it.each(["/get", "/search"])(
        "stores nothing when %s answers with an error page",
        async (endpoint) => {
            addTrack("track", { duration: 200 });
            mockAxiosGet.mockImplementation(async (url: string) => {
                if (url.endsWith(endpoint)) {
                    return { data: "<html>Bad gateway</html>" };
                }
                if (url.endsWith("/get")) throw httpError(404);
                return { data: [] };
            });

            await expect(view("track")).resolves.toEqual(NO_LYRICS);

            expect(storedLyrics.size).toBe(0);
            expect(redisValues.has(PAUSE_KEY)).toBe(true);
        },
    );

    it("stores nothing when one of several requests fails", async () => {
        addTrack("track", { duration: 200 });
        mockAxiosGet
            .mockRejectedValueOnce(httpError(404))
            .mockRejectedValueOnce(httpError(500));

        await expect(view("track")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(storedLyrics.size).toBe(0);
    });

    /** Like Axios: a request without an answer fails after its own timeout. */
    function requestWithoutAnswer(
        _url: string,
        { timeout }: { timeout: number },
    ): Promise<never> {
        return new Promise((_resolve, reject) => {
            setTimeout(() => {
                reject(
                    Object.assign(new Error("timeout"), {
                        code: "ECONNABORTED",
                    }),
                );
            }, timeout);
        });
    }

    it("stores nothing and pauses when LRCLIB does not answer", async () => {
        mockAxiosGet.mockImplementation(requestWithoutAnswer);

        await expect(view("track")).resolves.toEqual(NO_LYRICS);
        await expect(getLyrics("other")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(storedLyrics.size).toBe(0);
    });

    it("pauses also when the lookup ended before its last request", async () => {
        addTrack("track", { duration: 200 });
        mockAxiosGet
            .mockImplementationOnce(async () => {
                await new Promise((resolve) => setTimeout(resolve, 5_000));
                throw httpError(404);
            })
            .mockImplementation(requestWithoutAnswer);
        const first = getLyrics("track");

        await jest.advanceTimersByTimeAsync(12_000);
        await expect(first).resolves.toEqual(NO_LYRICS);
        await jest.advanceTimersByTimeAsync(4_000);
        await expect(getLyrics("other")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(storedLyrics.size).toBe(0);
    });

    it("does not pause when lookups only wait for their turn", async () => {
        mockAxiosGet.mockRejectedValue(httpError(404));
        const ids = Array.from({ length: 10 }, (_, index) => `song-${index}`);
        ids.forEach((id) => addTrack(id, { duration: 200 }));

        const views = Promise.all(ids.map((id) => getLyrics(id)));
        await jest.advanceTimersByTimeAsync(20_000);
        await views;
        expect(redisValues.has(PAUSE_KEY)).toBe(false);

        answerWithLyrics();
        await expect(view("other")).resolves.toMatchObject({
            source: "lrclib",
        });
    });

    it("drops waiting requests when LRCLIB starts to fail", async () => {
        mockAxiosGet.mockRejectedValue(httpError(500));
        const ids = Array.from({ length: 10 }, (_, index) => `song-${index}`);
        ids.forEach((id) => addTrack(id));

        const views = Promise.all(ids.map((id) => getLyrics(id)));
        await jest.advanceTimersByTimeAsync(11_000);

        await expect(views).resolves.toEqual(ids.map(() => NO_LYRICS));
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(storedLyrics.size).toBe(0);
    });

    it("pauses in this process when Redis rejects the write", async () => {
        mockRedisSetEx.mockRejectedValue(new Error("OOM command not allowed"));
        mockAxiosGet.mockRejectedValue(httpError(500));

        await view("track");
        await expect(getLyrics("other")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it("does not ask LRCLIB again while a stored miss is valid", async () => {
        storeMiss("track", 30 * DAY_MS - 60_000);
        answerWithLyrics();

        await expect(getLyrics("track")).resolves.toEqual(NO_LYRICS);

        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("replaces a stored miss after 30 days", async () => {
        storeMiss("track", 30 * DAY_MS);
        answerWithLyrics();

        await expect(view("track")).resolves.toMatchObject({
            source: "lrclib",
        });
        expect(storedLyrics.get("track")?.plainLyrics).toBe("From LRCLIB");
    });

    it("renews an expired miss when LRCLIB still has no lyrics", async () => {
        storeMiss("track", 31 * DAY_MS);

        await view("track");
        await view("track");

        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    });

    it("keeps an expired miss unchanged when LRCLIB fails", async () => {
        const updatedAt = storeMiss("track", 31 * DAY_MS);
        mockAxiosGet.mockRejectedValue(httpError(500));

        await expect(view("track")).resolves.toEqual(NO_LYRICS);

        expect(storedLyrics.get("track")?.updatedAt).toEqual(updatedAt);
    });

    it("does not cache a failure for a song outside the library", async () => {
        const song = { artistName: "Artist", trackName: "Song" };
        mockAxiosGet.mockRejectedValueOnce(httpError(500));

        await expect(view("tidal:1", song)).resolves.toEqual(NO_LYRICS);
        expect([...redisValues.keys()]).toEqual([PAUSE_KEY]);

        answerWithLyrics();
        await jest.advanceTimersByTimeAsync(30_000);
        await expect(view("tidal:1", song)).resolves.toMatchObject({
            source: "lrclib",
        });
    });
});
