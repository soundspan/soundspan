import { EventEmitter, getEventListeners } from "node:events";
import { setRuntimeDrainState } from "../../utils/runtimeLifecycle";
import type { TrackMatch } from "../soulseek";

const mockSearch = jest.fn();
const mockDownload = jest.fn();
const mockLogin = jest.fn();
const mockSessionLog = jest.fn();
const mockMkdir = jest.fn();
const mockPublish = jest.fn();
const mockRm = jest.fn();
jest.mock("fs/promises", () => ({
    mkdir: (...args: unknown[]) => mockMkdir(...args),
    rm: (...args: unknown[]) => mockRm(...args),
}));
jest.mock("../soulseek/publishDownload", () => ({
    publishDownload: (...args: unknown[]) => mockPublish(...args),
}));
jest.mock("../soulseek/slskSession", () => ({
    ...jest.requireActual("../soulseek/slskSession"),
    createSoulseekClient: () =>
        Object.assign(new EventEmitter(), {
            search: mockSearch,
            download: mockDownload,
            destroy: jest.fn(),
        }),
    loginSoulseekClient: (...args: unknown[]) => mockLogin(...args),
}));
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: async () => ({
        soulseekUsername: "fixture",
        soulseekPassword: "fixture",
    }),
}));
jest.mock("../../utils/playlistLogger", () => ({
    sessionLog: (...args: unknown[]) => mockSessionLog(...args),
}));
jest.mock("../../utils/logger", () => ({
    logger: {
        child: () => ({
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        }),
    },
}));
jest.mock("../../metrics", () => ({
    recordSoulseekAlbumFolderDecision: jest.fn(),
}));

import { soulseekService } from "../soulseek";

function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>((release) => {
        resolve = release;
    });
    return { promise, resolve };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const empty = { found: false, bestMatch: null, allMatches: [] };
const nonAudio = [
    { user: "peer", file: "notes.txt", size: 256, slots: true, speed: 400 },
];
const tracks = (size: number) =>
    Array.from({ length: size }, (_, index) => ({
        artist: "Artist",
        album: "Album",
        title: "Song " + index,
    }));

function batch(size: number, signal?: AbortSignal) {
    return soulseekService.searchAndDownloadBatch(
        tracks(size),
        "/music",
        4,
        size,
        { signal },
    );
}

function heldSearches() {
    const waiting = latch();
    let active = 0,
        peak = 0;
    mockSearch.mockImplementation(async () => {
        peak = Math.max(peak, ++active);
        await waiting.promise;
        active--;
        return nonAudio;
    });
    return { release: waiting.resolve, counts: () => ({ peak, active }) };
}

beforeEach(() => {
    jest.clearAllMocks();
    mockLogin.mockReset().mockResolvedValue(undefined);
    mockSearch.mockReset().mockResolvedValue(nonAudio);
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    setRuntimeDrainState(false);
    soulseekService.disconnect();
});

describe("Soulseek batch searches", () => {
    it("starts all 30 album searches before any finishes and preserves order", async () => {
        const held = heldSearches();
        const job = batch(30);
        await tick();
        const starts = mockSearch.mock.calls.length;
        held.release();
        const result = await job;
        expect(starts).toBe(30);
        expect(result.errors).toEqual(
            tracks(30).map(
                ({ title }) =>
                    "Artist - " + title + ": No match found on Soulseek",
            ),
        );
    });

    it("shares 64 slots across two albums and preserves both track orders", async () => {
        await soulseekService.connect();
        jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick"] });
        const held = heldSearches();
        const firstAlbum = tracks(40);
        const secondAlbum = tracks(31).map((track) => ({
            ...track,
            artist: "Second",
        }));
        const jobs = [firstAlbum, secondAlbum].map((album) =>
            soulseekService.searchAndDownloadBatch(
                album,
                "/music",
                4,
                album.length,
            ),
        );
        await jest.advanceTimersByTimeAsync(0);
        const starts = mockSearch.mock.calls.map(([query]) => query.req);
        held.release();
        const [first, second] = await Promise.all(jobs);
        const queries = [...firstAlbum, ...secondAlbum].map(
            ({ artist, title }) => artist + " " + title,
        );
        expect(starts).toEqual(queries.slice(0, 64));
        expect(mockSearch.mock.calls.map(([query]) => query.req)).toEqual(
            queries,
        );
        expect(first.failed).toBe(40);
        expect(second.failed).toBe(31);
        const misses = (album: typeof firstAlbum) =>
            album.map(
                ({ artist, title }) =>
                    artist + " - " + title + ": No match found on Soulseek",
            );
        expect(first.errors).toEqual(misses(firstAlbum));
        expect(second.errors).toEqual(misses(secondAlbum));
    });

    it("serves ten 30-track albums with at most 64 active searches", async () => {
        const held = heldSearches();
        const jobs = Array.from({ length: 10 }, () => batch(30));
        await tick();
        held.release();
        const results = await Promise.all(jobs);
        expect(held.counts()).toEqual({ peak: 64, active: 0 });
        expect(mockSearch).toHaveBeenCalledTimes(300);
        expect(results.flatMap((r) => r.errors)).not.toContainEqual(
            expect.stringContaining("queue is full"),
        );
    });

    it("admits 2,000 waiting searches, rejects excess and reuses the queue", async () => {
        await soulseekService.connect();
        jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick"] });
        const held = heldSearches();
        const accepted = Array.from({ length: 32 }, () => batch(64));
        accepted.push(batch(16));
        const extra = batch(2);
        await jest.advanceTimersByTimeAsync(0);
        const starts = mockSearch.mock.calls.length;
        held.release();
        const results = await Promise.all(accepted);
        const rejected = await extra;
        expect(rejected.failed).toBe(2);
        expect(rejected.incompleteSearch).toBe(true);
        expect(rejected.outcomes).toMatchObject([
            { searchFailure: "capacity" },
            { searchFailure: "capacity" },
        ]);
        expect(rejected.errors).toEqual([
            "Artist - Song 0: Soulseek search queue is full",
            "Artist - Song 1: Soulseek search queue is full",
        ]);
        expect(starts).toBe(64);
        expect(results.map((r) => r.failed)).toEqual([
            ...Array(32).fill(64),
            16,
        ]);
        expect(results.every((r) => !r.incompleteSearch)).toBe(true);
        expect(mockSearch).toHaveBeenCalledTimes(2064);
        await batch(1);
        expect(mockSearch).toHaveBeenCalledTimes(2065);
    });

    it("does no work when already cancelled", async () => {
        const error = new Error("stopped");
        await expect(batch(5, AbortSignal.abort(error))).rejects.toBe(error);
        expect(mockLogin).not.toHaveBeenCalled();
        expect(mockSearch).not.toHaveBeenCalled();
    });

    it("removes queued searches on cancellation without consuming a slot", async () => {
        const held = heldSearches();
        const controller = new AbortController();
        const reason = new Error("cancel queued");
        const first = batch(64);
        const queued = Array.from({ length: 5 }, () =>
            batch(4, controller.signal),
        );
        const settled = Promise.allSettled(queued);
        await tick();
        controller.abort(reason);
        const replacement = batch(1);
        await tick();
        const beforeRelease = mockSearch.mock.calls.length;
        held.release();
        await first;
        const [last, outcomes] = await Promise.all([replacement, settled]);
        expect(
            outcomes.every(
                (r) => r.status === "rejected" && r.reason === reason,
            ),
        ).toBe(true);
        expect(beforeRelease).toBe(64);
        expect(last.errors[0]).toContain("No match");
        expect(mockSearch).toHaveBeenCalledTimes(65);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    });

    it.each(["caller", "shutdown", "disconnect"])(
        "retains physical slots after %s cancellation",
        async (source) => {
            const held = heldSearches();
            const controller = new AbortController();
            let stopped = false;
            const result = batch(65, controller.signal).then(
                () => false,
                () => {
                    stopped = true;
                    return true;
                },
            );
            await tick();
            if (source === "caller") controller.abort();
            if (source === "shutdown") setRuntimeDrainState(true);
            if (source === "disconnect") soulseekService.disconnect();
            await tick();
            const stoppedEarly = stopped;
            setRuntimeDrainState(false);
            const fresh = batch(1);
            await tick();
            const beforeRelease = mockSearch.mock.calls.length;
            held.release();
            await expect(result).resolves.toBe(true);
            await fresh;
            expect(stoppedEarly).toBe(true);
            expect(beforeRelease).toBe(64);
            expect(mockSearch).toHaveBeenCalledTimes(65);
            expect(held.counts()).toEqual({ peak: 64, active: 0 });
            expect(mockDownload).not.toHaveBeenCalled();
        },
    );

    it("does not start a search after cancellation during shared login", async () => {
        const waiting = latch();
        mockLogin.mockReturnValueOnce(waiting.promise);
        const controller = new AbortController();
        const outcome = Promise.allSettled([batch(2, controller.signal)]);
        await tick();
        controller.abort();
        waiting.resolve();
        await tick();
        expect((await outcome)[0].status).toBe("rejected");
        expect(mockSearch).not.toHaveBeenCalled();
        await batch(1);
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(mockLogin).toHaveBeenCalledTimes(1);
    });

    it("rejects new intake while draining and reopens once on reset", async () => {
        setRuntimeDrainState(true);
        setRuntimeDrainState(true);
        await expect(batch(1)).rejects.toThrow("draining");
        expect(mockSearch).not.toHaveBeenCalled();
        setRuntimeDrainState(false);
        await batch(1);
        expect(mockSearch).toHaveBeenCalledTimes(1);
    });
});

describe("Soulseek search deadlines", () => {
    it("stops waiting for stalled calls and accounts for the physical work until it finishes", async () => {
        await soulseekService.connect();
        jest.useFakeTimers();
        const held = heldSearches();
        const work = batch(64);
        const queued = batch(1);
        await jest.advanceTimersByTimeAsync(120_001);
        const active = mockSearch.mock.calls.length;
        await jest.advanceTimersByTimeAsync(31 * 120_000);
        held.release();
        await jest.advanceTimersByTimeAsync(0);
        const [expired, waiting] = await Promise.all([work, queued]);
        expect(active).toBe(64);
        expect(expired.errors).toHaveLength(64);
        expect(expired.incompleteSearch).toBe(true);
        expect(expired.outcomes[0]).toMatchObject({ searchFailure: "timeout" });
        expect(waiting.incompleteSearch).toBe(true);
        expect(waiting.outcomes[0]).toMatchObject({
            searchFailure: "capacity",
        });
        expect(
            expired.errors.every((x) =>
                x.endsWith("Soulseek search timed out"),
            ),
        ).toBe(true);
        expect(waiting.errors).toEqual([
            "Artist - Song 0: Soulseek search queue timed out",
        ]);
        expect(mockSearch).toHaveBeenCalledTimes(64);
        expect(jest.getTimerCount()).toBe(0);
    });
});

function offer(username: string): TrackMatch {
    return {
        username,
        filename: "Song.flac",
        fullPath: "album/Song.flac",
        score: 100,
        size: 2048,
        quality: "FLAC",
    };
}

describe("Soulseek batch transfers", () => {
    beforeEach(() => {
        const match = offer("first");
        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            found: true,
            bestMatch: match,
            allMatches: [match],
        });
        mockDownload.mockReset().mockResolvedValue({});
        mockMkdir.mockReset().mockResolvedValue(undefined);
        mockPublish
            .mockReset()
            .mockImplementation(async (_staged, target) => target);
        mockRm.mockReset().mockResolvedValue(undefined);
    });

    it("honors shutdown between directory creation and transfer", async () => {
        mockMkdir.mockImplementationOnce(async () =>
            setRuntimeDrainState(true),
        );
        await expect(batch(1)).rejects.toThrow("draining");
        expect(mockDownload).not.toHaveBeenCalled();
        expect(mockPublish).not.toHaveBeenCalled();
    });

    it("removes the staged file when the batch stops before publication", async () => {
        const controller = new AbortController();
        const reason = new Error("cancel");
        mockPublish.mockImplementationOnce(async (_staged, _target, signal) => {
            controller.abort(reason);
            signal.throwIfAborted();
        });
        await expect(batch(1, controller.signal)).rejects.toBe(reason);
        expect(mockRm).toHaveBeenCalledWith(
            mockDownload.mock.calls[0][0].path,
            { force: true },
        );
    });

    it("aborts only the cancelled attempt and never removes a sibling partial file", async () => {
        const waiting = latch();
        mockDownload.mockImplementation(
            ({ signal }) =>
                new Promise((resolve, reject) => {
                    signal.addEventListener(
                        "abort",
                        () => reject(new Error("cancel")),
                        { once: true },
                    );
                    waiting.promise.then(() => resolve({}));
                }),
        );
        const controller = new AbortController();
        const first = Promise.allSettled([batch(1, controller.signal)]);
        await tick();
        const second = batch(1);
        await tick();
        controller.abort();
        await tick();
        const cleaned = mockRm.mock.calls.length;
        waiting.resolve();
        const [cancelled, completed] = await Promise.all([first, second]);
        expect(cancelled[0].status).toBe("rejected");
        expect(completed.successful).toBe(1);
        const [a, b] = mockDownload.mock.calls.map(([input]) => input);
        expect(a.signal.aborted).toBe(true);
        expect(b.signal.aborted).toBe(false);
        expect(a.path).not.toBe(b.path);
        expect(cleaned).toBe(1);
        expect(mockRm.mock.calls).toEqual([[a.path, { force: true }]]);
        expect(mockPublish.mock.calls).toEqual([
            [b.path, completed.files[0], expect.any(AbortSignal)],
        ]);
    });

    it.each(["complete", "failed"])(
        "cleans an SDK write that settles as %s after batch cancellation",
        async (status) => {
            const directory = latch();
            const files = new Set<string>();
            mockRm.mockImplementation(async (name: string) =>
                files.delete(name),
            );
            mockDownload.mockImplementationOnce(async ({ path }) => {
                await directory.promise;
                files.add(path);
                if (status === "failed") throw new Error("write failed");
                return {};
            });
            const controller = new AbortController();
            const cancelled = Promise.allSettled([batch(1, controller.signal)]);
            await tick();
            controller.abort();
            expect((await cancelled)[0].status).toBe("rejected");
            expect(mockRm).toHaveBeenCalledTimes(1);
            directory.resolve();
            await tick();
            expect(mockPublish).not.toHaveBeenCalled();
            expect(files.size).toBe(0);
        },
    );

    it("cleans a late batch write after the transfer timeout", async () => {
        await soulseekService.connect();
        jest.useFakeTimers();
        const directory = latch();
        mockDownload.mockReturnValueOnce(directory.promise);
        const work = batch(1);
        await jest.advanceTimersByTimeAsync(60_001);
        expect((await work).failed).toBe(1);
        const path = mockDownload.mock.calls[0][0].path;
        mockRm.mockClear();
        directory.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(mockRm.mock.calls).toEqual([[path, { force: true }]]);
        expect(mockPublish).not.toHaveBeenCalled();
    });

    it("isolates cancellable downloads from a shared partial path", async () => {
        const controller = new AbortController();
        const work = soulseekService.downloadTrack(
            offer("first"),
            "/music/file",
            0,
            "/music/file.part",
            { signal: controller.signal },
        );
        await expect(work).resolves.toMatchObject({ success: true });
        expect(mockDownload.mock.calls[0][0].path).toMatch(
            /^\/music\/\.soundspan-[a-f0-9-]+\.part$/,
        );
    });

    it("does not clean a reused single-track path after late settlement", async () => {
        await soulseekService.connect();
        jest.useFakeTimers();
        const late = latch();
        mockDownload.mockReturnValueOnce(late.promise);
        const work = soulseekService.downloadTrack(
            offer("first"),
            "/music/file",
        );
        await jest.advanceTimersByTimeAsync(60_001);
        expect((await work).success).toBe(false);
        expect(mockRm).toHaveBeenCalledWith("/music/file.part", {
            force: true,
        });
        mockRm.mockClear();
        late.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(mockRm).not.toHaveBeenCalled();
    });

    it("awaits partial-file cleanup on an ordinary transfer failure", async () => {
        const cleanup = latch();
        mockDownload.mockRejectedValueOnce(new Error("failed"));
        mockRm.mockReturnValueOnce(cleanup.promise);
        let finished = false;
        const work = batch(1).finally(() => {
            finished = true;
        });
        await tick();
        const whileCleaning = finished;
        cleanup.resolve();
        expect((await work).failed).toBe(1);
        expect(whileCleaning).toBe(false);
        expect(mockRm).toHaveBeenCalledTimes(1);
    });

    it("does not start a new transfer or retry after a stop", async () => {
        const matches = [offer("first"), offer("second")];
        const controller = new AbortController();
        jest.spyOn(soulseekService, "searchTrack").mockResolvedValue({
            ...empty,
            found: true,
            bestMatch: matches[0],
            allMatches: matches,
        });
        const reason = new Error("cancel transfers");
        const transfer = jest
            .spyOn(soulseekService, "downloadTrack")
            .mockImplementation(async () => {
                controller.abort(reason);
                return { success: false, error: "stopped" };
            });
        await expect(
            soulseekService.searchAndDownloadBatch(tracks(3), "/music", 1, 3, {
                signal: controller.signal,
            }),
        ).rejects.toBe(reason);
        expect(transfer).toHaveBeenCalledTimes(1);
    });
});
