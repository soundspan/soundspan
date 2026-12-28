import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const mockScopedLogger = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
const mockLogger = {
    ...mockScopedLogger,
    child: jest.fn(() => mockScopedLogger),
};
let mockTranscodeCachePath = "";
let mockMaxBytes = 10 * 1024 * 1024;
let mockMaxEntries = 100;

jest.mock("../../utils/logger", () => ({ logger: mockLogger }));

jest.mock("../../config", () => ({
    config: {
        get music() {
            return { transcodeCachePath: mockTranscodeCachePath };
        },
        browseImageCache: {
            get maxBytes() {
                return mockMaxBytes;
            },
            get maxEntries() {
                return mockMaxEntries;
            },
        },
    },
}));

jest.mock("../imageProxy", () => ({
    fetchExternalImage: jest.fn(),
}));

type FetchExternalImageFn = typeof import("../imageProxy").fetchExternalImage;

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

async function loadBrowseImageCache() {
    jest.resetModules();
    const module = await import("../browseImageCache");
    const { fetchExternalImage } = jest.requireMock("../imageProxy") as {
        fetchExternalImage: jest.MockedFunction<FetchExternalImageFn>;
    };
    return { ...module, fetchExternalImage };
}

async function cacheFootprint(cacheDir: string) {
    const files = await fs.readdir(cacheDir);
    const sizes = await Promise.all(
        files.map(
            async (file) => (await fs.stat(path.join(cacheDir, file))).size,
        ),
    );
    return {
        files,
        imageEntries: files.filter((file) => file.endsWith(".img")),
        totalBytes: sizes.reduce((sum, size) => sum + size, 0),
    };
}

const IMAGE_BYTES = 700;
const HOUR_MS = 60 * 60 * 1000;

function imageUrl(name: string): string {
    return `https://resources.tidal.com/images/${name}.jpg`;
}

/** Polls until background maintenance has reached the expected directory state. */
async function waitFor(condition: () => Promise<boolean>): Promise<void> {
    for (let attempt = 0; attempt < 400; attempt += 1) {
        if (await condition()) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("Condition was not met in time");
}

/** Reports whether work settles while another operation is held open. */
async function settlesPromptly(work: Promise<unknown>): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 1_000);
    });
    const settled = work.then(() => true);
    return Promise.race([settled, deadline]).finally(() => clearTimeout(timer));
}

async function countImages(cacheDir: string): Promise<number> {
    const files = await fs.readdir(cacheDir);
    return files.filter((file) => file.endsWith(".img")).length;
}

describe("browseImageCache disk quota", () => {
    let tempDir: string;
    let cacheDir: string;

    function cachePath(key: string, extension: "img" | "meta"): string {
        return path.join(cacheDir, `${key}.${extension}`);
    }

    async function exists(filePath: string): Promise<boolean> {
        return fs.access(filePath).then(
            () => true,
            () => false,
        );
    }

    async function seedFile(filePath: string, ageMs: number): Promise<void> {
        const time = new Date(Date.now() - ageMs);
        await fs.mkdir(cacheDir, { recursive: true });
        await fs.writeFile(filePath, Buffer.alloc(IMAGE_BYTES, 1));
        await fs.utimes(filePath, time, time);
    }

    async function seedEntry(key: string, ageMs: number): Promise<void> {
        await seedFile(cachePath(key, "img"), ageMs);
        await seedFile(cachePath(key, "meta"), ageMs);
    }

    /** Loads one independent backend process that shares the cache directory. */
    async function startProcess() {
        const cache = await loadBrowseImageCache();
        cache.fetchExternalImage.mockImplementation(async ({ url }) => ({
            ok: true,
            url,
            buffer: Buffer.alloc(IMAGE_BYTES, 1),
            contentType: "image/jpeg",
            etag: "etag",
        }));
        /** Caches a new image and fails the test when it is not stored. */
        const store = async (name: string): Promise<void> => {
            const entry = await cache.fetchAndCacheBrowseImage(imageUrl(name));
            if (!entry || !(await exists(entry.filePath))) {
                throw new Error(`Image ${name} was not stored`);
            }
        };
        return { ...cache, store };
    }

    beforeEach(async () => {
        jest.clearAllMocks();
        tempDir = await fs.mkdtemp(
            path.join(os.tmpdir(), "soundspan-browse-image-cache-"),
        );
        mockTranscodeCachePath = path.join(tempDir, "transcodes");
        cacheDir = path.join(tempDir, "covers", "browse");
        mockMaxBytes = 1_450;
        mockMaxEntries = 2;
    });

    afterEach(async () => {
        await fs.rm(tempDir, { recursive: true, force: true });
    });

    it("bounds unique-query churn by configured bytes and entries", async () => {
        mockMaxEntries = 10;
        const { fetchAndCacheBrowseImage, fetchExternalImage } =
            await loadBrowseImageCache();
        fetchExternalImage.mockImplementation(async () => ({
            ok: true,
            url: "https://listen.tidal.com/image",
            buffer: Buffer.alloc(700, 1),
            contentType: "image/jpeg",
            etag: "etag",
        }));

        for (let index = 0; index < 4; index += 1) {
            await fetchAndCacheBrowseImage(
                `https://listen.tidal.com/image?id=cover&nonce=${index}`,
            );
        }

        const footprint = await cacheFootprint(cacheDir);
        expect(footprint.imageEntries).toHaveLength(2);
        expect(footprint.files).toHaveLength(4);
        expect(footprint.totalBytes).toBeLessThanOrEqual(mockMaxBytes);
        expect(footprint.files.some((file) => file.endsWith(".tmp"))).toBe(
            false,
        );
    });

    it("evicts the least-recently-used image and its metadata sidecar", async () => {
        mockMaxBytes = 10_000;
        mockMaxEntries = 2;
        const {
            browseImageCacheKey,
            fetchAndCacheBrowseImage,
            fetchExternalImage,
            getBrowseImageFromCache,
        } = await loadBrowseImageCache();
        fetchExternalImage.mockResolvedValue({
            ok: true,
            url: "https://resources.tidal.com/images/cover.jpg",
            buffer: Buffer.alloc(700, 1),
            contentType: "image/jpeg",
            etag: "etag",
        });
        const firstUrl = "https://resources.tidal.com/images/first.jpg";
        const secondUrl = "https://resources.tidal.com/images/second.jpg";
        const thirdUrl = "https://resources.tidal.com/images/third.jpg";
        await fetchAndCacheBrowseImage(firstUrl);
        await fetchAndCacheBrowseImage(secondUrl);

        const firstKey = browseImageCacheKey(firstUrl);
        const secondKey = browseImageCacheKey(secondUrl);
        const oldTime = new Date("2025-01-01T00:00:00.000Z");
        const newerTime = new Date("2025-01-02T00:00:00.000Z");
        await Promise.all([
            fs.utimes(path.join(cacheDir, `${firstKey}.img`), oldTime, oldTime),
            fs.utimes(
                path.join(cacheDir, `${firstKey}.meta`),
                oldTime,
                oldTime,
            ),
            fs.utimes(
                path.join(cacheDir, `${secondKey}.img`),
                newerTime,
                newerTime,
            ),
            fs.utimes(
                path.join(cacheDir, `${secondKey}.meta`),
                newerTime,
                newerTime,
            ),
        ]);

        await expect(getBrowseImageFromCache(firstKey)).resolves.not.toBeNull();
        await fetchAndCacheBrowseImage(thirdUrl);

        const thirdKey = browseImageCacheKey(thirdUrl);
        await expect(
            fs.access(path.join(cacheDir, `${firstKey}.img`)),
        ).resolves.toBeUndefined();
        await expect(
            fs.access(path.join(cacheDir, `${firstKey}.meta`)),
        ).resolves.toBeUndefined();
        await expect(
            fs.access(path.join(cacheDir, `${secondKey}.img`)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
            fs.access(path.join(cacheDir, `${secondKey}.meta`)),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
            fs.access(path.join(cacheDir, `${thirdKey}.img`)),
        ).resolves.toBeUndefined();
    });

    it.each([
        "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
        "https://lh3.googleusercontent.com/image-id=w100-h100",
        "https://yt3.ggpht.com/image-id=s100-c-k-c0x00ffffff-no-rj",
        "https://resources.tidal.com/images/album-id/640x640.jpg",
    ])("canonicalizes volatile query variants for %s", async (baseUrl) => {
        const { browseImageCacheKey } = await loadBrowseImageCache();

        expect(
            browseImageCacheKey(`${baseUrl}?sqp=first&rs=signature-one`),
        ).toBe(
            browseImageCacheKey(
                `${baseUrl}?sqp=second&rs=signature-two#ignored-fragment`,
            ),
        );
    });

    it("keeps path-based image transforms distinct", async () => {
        const { browseImageCacheKey } = await loadBrowseImageCache();

        expect(
            browseImageCacheKey(
                "https://lh3.googleusercontent.com/image-id=w100-h100",
            ),
        ).not.toBe(
            browseImageCacheKey(
                "https://lh3.googleusercontent.com/image-id=w200-h200",
            ),
        );
    });

    it("coalesces concurrent writes to one complete image-metadata pair", async () => {
        const { fetchAndCacheBrowseImage, fetchExternalImage } =
            await loadBrowseImageCache();
        const deferred = createDeferred<{
            ok: true;
            url: string;
            buffer: Buffer;
            contentType: string;
            etag: string;
        }>();
        fetchExternalImage.mockReturnValue(deferred.promise);
        const url = "https://i.ytimg.com/vi/concurrent/hqdefault.jpg";

        const first = fetchAndCacheBrowseImage(url);
        const second = fetchAndCacheBrowseImage(url);
        await Promise.resolve();
        expect(fetchExternalImage).toHaveBeenCalledTimes(1);
        deferred.resolve({
            ok: true,
            url,
            buffer: Buffer.alloc(700, 7),
            contentType: "image/webp",
            etag: "etag",
        });

        const [firstEntry, secondEntry] = await Promise.all([first, second]);
        expect(firstEntry).toEqual(secondEntry);
        expect(firstEntry).not.toBeNull();
        const footprint = await cacheFootprint(cacheDir);
        expect(footprint.imageEntries).toHaveLength(1);
        expect(footprint.files).toHaveLength(2);
        await expect(fs.readFile(firstEntry!.filePath)).resolves.toEqual(
            Buffer.alloc(700, 7),
        );
        await expect(
            fs.readFile(
                firstEntry!.filePath.replace(/\.img$/, ".meta"),
                "utf8",
            ),
        ).resolves.toBe("image/webp");
    });

    describe("full cache", () => {
        beforeEach(() => {
            mockMaxBytes = 10 * 1024 * 1024;
        });

        it("does not read the whole directory again for each write", async () => {
            mockMaxEntries = 320;
            const seeded = Array.from({ length: mockMaxEntries }, (_, index) =>
                index.toString(16).padStart(64, "0"),
            );
            for (const [index, key] of seeded.entries()) {
                await seedEntry(key, HOUR_MS - index * 1_000);
            }
            const { store } = await startProcess();
            await store("warm-up");
            await waitFor(
                async () => !(await exists(cachePath(seeded[0], "img"))),
            );

            const readdir = jest.spyOn(fs, "readdir");
            const stat = jest.spyOn(fs, "stat");
            const writes = 5;
            for (let index = 0; index < writes; index += 1) {
                await store(`new-${index}`);
            }
            const scans = readdir.mock.calls.length;
            const statCalls = stat.mock.calls.length;
            readdir.mockRestore();
            stat.mockRestore();

            expect(scans).toBe(0);
            // One lookup of the new image, and two files of the evicted one.
            expect(statCalls).toBeLessThanOrEqual(writes * 3);
            const { imageEntries } = await cacheFootprint(cacheDir);
            expect(imageEntries).toHaveLength(mockMaxEntries);
        });

        it.each(["writeFile", "unlink", "readdir"] as const)(
            "returns a hit while %s of another image is blocked",
            async (operation) => {
                mockMaxEntries = 2;
                const {
                    browseImageCacheKey,
                    fetchAndCacheBrowseImage,
                    store,
                    getBrowseImageFromCache,
                } = await startProcess();
                await store("first");
                await store("second");

                const started = createDeferred<void>();
                const gate = createDeferred<void>();
                const original = fs[operation] as (
                    ...args: unknown[]
                ) => Promise<unknown>;
                const spy = jest
                    .spyOn(fs, operation)
                    .mockImplementation(async (...args: unknown[]) => {
                        started.resolve();
                        await gate.promise;
                        return original(...args) as never;
                    });
                const write = fetchAndCacheBrowseImage(imageUrl("third"));
                await started.promise;

                const hit = getBrowseImageFromCache(
                    browseImageCacheKey(imageUrl("second")),
                );
                const settled = await settlesPromptly(hit);
                gate.resolve();
                await write;
                spy.mockRestore();

                expect(settled).toBe(true);
                await expect(hit).resolves.not.toBeNull();
            },
        );

        it("writes an image while the write of another image is blocked", async () => {
            const { fetchAndCacheBrowseImage } = await startProcess();
            const started = createDeferred<void>();
            const gate = createDeferred<void>();
            const original = fs.writeFile;
            const spy = jest
                .spyOn(fs, "writeFile")
                .mockImplementationOnce(async (...args) => {
                    started.resolve();
                    await gate.promise;
                    return original(...args);
                });
            const blocked = fetchAndCacheBrowseImage(imageUrl("blocked"));
            await started.promise;

            const other = fetchAndCacheBrowseImage(imageUrl("other"));
            const settled = await settlesPromptly(other);
            gate.resolve();
            await expect(other).resolves.not.toBeNull();
            await expect(blocked).resolves.not.toBeNull();
            spy.mockRestore();

            expect(settled).toBe(true);
        });

        it("returns to the limit after more concurrent writes than it allows", async () => {
            mockMaxEntries = 2;
            const { fetchAndCacheBrowseImage } = await startProcess();

            const entries = await Promise.all(
                Array.from({ length: 8 }, (_, index) =>
                    fetchAndCacheBrowseImage(imageUrl(`burst-${index}`)),
                ),
            );

            expect(entries).not.toContain(null);
            const footprint = await cacheFootprint(cacheDir);
            expect(footprint.imageEntries).toHaveLength(2);
            expect(footprint.files).toHaveLength(4);
        });

        it("does not evict an image whose write has not finished", async () => {
            mockMaxEntries = 1;
            const { store } = await startProcess();
            const published = createDeferred<void>();
            const gate = createDeferred<void>();
            let held = false;
            const original = fs.rename;
            const rename = jest
                .spyOn(fs, "rename")
                .mockImplementation(async (from, to) => {
                    await original(from, to);
                    if (held || String(to).endsWith(".meta")) return;
                    held = true;
                    published.resolve();
                    await gate.promise;
                });

            const slow = store("slow");
            await published.promise;
            await store("fast");
            gate.resolve();
            await slow;
            rename.mockRestore();

            await expect(countImages(cacheDir)).resolves.toBe(1);
        });

        it("evicts another image when one cannot be removed", async () => {
            mockMaxEntries = 2;
            const { browseImageCacheKey, store } = await startProcess();
            await store("stuck");
            const stuckKey = browseImageCacheKey(imageUrl("stuck"));
            const original = fs.unlink;
            const unlink = jest
                .spyOn(fs, "unlink")
                .mockImplementation(async (target) => {
                    if (String(target).includes(stuckKey)) {
                        throw new Error("permission denied");
                    }
                    return original(target);
                });
            for (const name of ["second", "third", "fourth"]) {
                await store(name);
            }
            unlink.mockRestore();

            await expect(countImages(cacheDir)).resolves.toBe(2);
        });

        it("evicts one image when only its metadata cannot be removed", async () => {
            mockMaxEntries = 2;
            const { browseImageCacheKey, store } = await startProcess();
            await store("first");
            await store("second");
            const original = fs.unlink;
            const unlink = jest
                .spyOn(fs, "unlink")
                .mockImplementation(async (target) => {
                    if (String(target).endsWith(".meta")) {
                        throw new Error("storage failure");
                    }
                    return original(target);
                });

            await store("third");
            unlink.mockRestore();

            const secondKey = browseImageCacheKey(imageUrl("second"));
            await expect(exists(cachePath(secondKey, "img"))).resolves.toBe(
                true,
            );
            await expect(countImages(cacheDir)).resolves.toBe(2);
        });

        it("does not grow past the limit when no image can be removed", async () => {
            mockMaxEntries = 2;
            const { fetchAndCacheBrowseImage, store } = await startProcess();
            await store("first");
            await store("second");
            const unlink = jest
                .spyOn(fs, "unlink")
                .mockRejectedValue(new Error("permission denied"));
            for (const name of ["third", "fourth"]) {
                await expect(
                    fetchAndCacheBrowseImage(imageUrl(name)),
                ).rejects.toThrow("permission denied");
            }
            unlink.mockRestore();

            await expect(countImages(cacheDir)).resolves.toBe(2);
        });

        it("uses the stored access times when hits finish out of order", async () => {
            mockMaxEntries = 2;
            const { browseImageCacheKey, store, getBrowseImageFromCache } =
                await startProcess();
            await store("earlier");
            await store("later");
            const earlierKey = browseImageCacheKey(imageUrl("earlier"));
            const laterKey = browseImageCacheKey(imageUrl("later"));
            const touched = createDeferred<void>();
            const gate = createDeferred<void>();
            const original = fs.utimes;
            const utimes = jest
                .spyOn(fs, "utimes")
                .mockImplementationOnce(async (...args) => {
                    await original(...args);
                    touched.resolve();
                    await gate.promise;
                });
            const pause = () =>
                new Promise((resolve) => setTimeout(resolve, 5));

            const earlierHit = getBrowseImageFromCache(earlierKey);
            await touched.promise;
            await pause();
            await getBrowseImageFromCache(laterKey);
            await pause();
            gate.resolve();
            await earlierHit;
            utimes.mockRestore();
            await store("new");

            await expect(exists(cachePath(earlierKey, "img"))).resolves.toBe(
                false,
            );
            await expect(exists(cachePath(laterKey, "img"))).resolves.toBe(
                true,
            );
        });

        it("does not count an image whose write failed", async () => {
            mockMaxEntries = 2;
            const { browseImageCacheKey, fetchAndCacheBrowseImage, store } =
                await startProcess();
            await store("first");
            await store("second");
            const spy = jest
                .spyOn(fs, "writeFile")
                .mockRejectedValueOnce(new Error("disk full"));
            await expect(
                fetchAndCacheBrowseImage(imageUrl("failed")),
            ).resolves.toBeNull();
            spy.mockRestore();

            await store("fourth");

            const secondKey = browseImageCacheKey(imageUrl("second"));
            await expect(exists(cachePath(secondKey, "img"))).resolves.toBe(
                true,
            );
        });
    });

    it("keeps the least-recently-used order of the files after a restart", async () => {
        mockMaxBytes = 10_000;
        mockMaxEntries = 3;
        const [oldest, middle, newest] = ["c", "a", "b"].map((digit) =>
            digit.repeat(64),
        );
        await seedEntry(newest, 1 * HOUR_MS);
        await seedEntry(oldest, 3 * HOUR_MS);
        await seedEntry(middle, 2 * HOUR_MS);
        const { store } = await startProcess();

        await store("after-restart");
        await waitFor(async () => !(await exists(cachePath(oldest, "meta"))));

        const { imageEntries } = await cacheFootprint(cacheDir);
        expect(imageEntries).toHaveLength(3);
        expect(imageEntries).toEqual(
            expect.arrayContaining([`${middle}.img`, `${newest}.img`]),
        );
    });

    it("evicts in the stored order while the first sync is slow", async () => {
        mockMaxBytes = 10_000;
        mockMaxEntries = 2;
        const [older, newer] = ["f", "0"].map((digit) => digit.repeat(64));
        await seedEntry(older, 2 * HOUR_MS);
        await seedEntry(newer, 1 * HOUR_MS);
        const { store } = await startProcess();
        const originalReaddir = fs.readdir as unknown as (
            ...args: unknown[]
        ) => Promise<{ name: string }[]>;
        const readdir = jest
            .spyOn(fs, "readdir")
            .mockImplementation(async (...args: unknown[]) => {
                const listing = await originalReaddir(...args);
                // The sync finds the newer image first.
                return listing.sort((left, right) =>
                    left.name.localeCompare(right.name),
                ) as never;
            });
        const originalStat = fs.stat as (
            ...args: unknown[]
        ) => Promise<unknown>;
        const olderFound = createDeferred<void>();
        const stat = jest
            .spyOn(fs, "stat")
            .mockImplementation(async (...args: unknown[]) => {
                if (String(args[0]).includes(older)) {
                    olderFound.resolve();
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }
                return originalStat(...args) as never;
            });
        const evicted: string[] = [];
        const originalUnlink = fs.unlink;
        const unlink = jest
            .spyOn(fs, "unlink")
            .mockImplementation(async (target) => {
                evicted.push(path.basename(String(target)));
                return originalUnlink(target);
            });

        await store("one");
        await olderFound.promise;
        await store("two");
        await waitFor(async () => evicted.length >= 4);
        readdir.mockRestore();
        stat.mockRestore();
        unlink.mockRestore();

        expect(evicted.filter((file) => file.endsWith(".img"))).toEqual([
            `${older}.img`,
            `${newer}.img`,
        ]);
    });

    describe("directory shared with another process", () => {
        beforeEach(() => {
            mockMaxBytes = 10 * 1024 * 1024;
        });

        it("keeps the image that another process used last", async () => {
            const { browseImageCacheKey, store } = await startProcess();
            await store("first");
            await store("second");
            const firstKey = browseImageCacheKey(imageUrl("first"));
            const secondKey = browseImageCacheKey(imageUrl("second"));
            const later = new Date(Date.now() + 1_000);
            await fs.utimes(cachePath(firstKey, "img"), later, later);

            await store("third");

            await expect(exists(cachePath(firstKey, "img"))).resolves.toBe(
                true,
            );
            await expect(exists(cachePath(secondKey, "img"))).resolves.toBe(
                false,
            );
        });

        it("keeps a new image when the clock of another process is ahead", async () => {
            for (const digit of ["a", "b"]) {
                await seedEntry(digit.repeat(64), -HOUR_MS);
            }
            const { store } = await startProcess();

            await store("new");

            await expect(countImages(cacheDir)).resolves.toBe(2);
        });

        it("does not evict for images that it only read and another process replaced", async () => {
            const { browseImageCacheKey, store, getBrowseImageFromCache } =
                await startProcess();
            await store("first");
            const passing = ["a", "b", "c", "d"].map((digit) =>
                digit.repeat(64),
            );
            for (const key of passing) {
                await seedEntry(key, 0);
                await expect(
                    getBrowseImageFromCache(key),
                ).resolves.not.toBeNull();
                await fs.unlink(cachePath(key, "img"));
                await fs.unlink(cachePath(key, "meta"));
            }

            await store("second");

            const firstKey = browseImageCacheKey(imageUrl("first"));
            await expect(exists(cachePath(firstKey, "img"))).resolves.toBe(
                true,
            );
        });

        it("does not evict again for an image that another process evicted", async () => {
            const { browseImageCacheKey, store } = await startProcess();
            await store("first");
            await store("second");
            const firstKey = browseImageCacheKey(imageUrl("first"));
            const secondKey = browseImageCacheKey(imageUrl("second"));
            await fs.unlink(cachePath(firstKey, "img"));
            await fs.unlink(cachePath(firstKey, "meta"));

            await store("third");

            await expect(exists(cachePath(secondKey, "img"))).resolves.toBe(
                true,
            );
        });

        it("finds images that another process wrote and stays near the limit", async () => {
            mockMaxEntries = 64;
            const processes = [await startProcess(), await startProcess()];
            for (let index = 0; index < 100; index += 1) {
                for (const [id, cache] of processes.entries()) {
                    await cache.store(`process-${id}-${index}`);
                }
            }

            // Each process may write 1/32 of the limit before it looks again.
            const allowed = mockMaxEntries + processes.length * 2;
            await waitFor(async () => (await countImages(cacheDir)) <= allowed);
        });

        it("looks again when images were written during a sync", async () => {
            mockMaxEntries = 64;
            const { store } = await startProcess();
            await store("own-0");
            const listed = createDeferred<void>();
            const gate = createDeferred<void>();
            const original = fs.readdir as (
                ...args: unknown[]
            ) => Promise<unknown>;
            const spy = jest
                .spyOn(fs, "readdir")
                .mockImplementationOnce(async (...args: unknown[]) => {
                    const listing = await original(...args);
                    listed.resolve();
                    await gate.promise;
                    return listing as never;
                });
            await store("own-1");
            await listed.promise;
            for (let index = 0; index < mockMaxEntries; index += 1) {
                await seedEntry(index.toString(16).padStart(64, "0"), HOUR_MS);
            }
            await store("own-2");
            await store("own-3");

            gate.resolve();
            await waitFor(
                async () => (await countImages(cacheDir)) <= mockMaxEntries,
            );
            spy.mockRestore();
        });

        it("counts the new size of an image that another process replaced", async () => {
            mockMaxEntries = 100;
            mockMaxBytes = 5 * IMAGE_BYTES;
            const { browseImageCacheKey, store, getBrowseImageFromCache } =
                await startProcess();
            await store("other");
            await store("replaced");
            const replacedKey = browseImageCacheKey(imageUrl("replaced"));
            await fs.writeFile(
                cachePath(replacedKey, "img"),
                Buffer.alloc(3 * IMAGE_BYTES, 1),
            );
            await getBrowseImageFromCache(replacedKey);

            await store("new");

            const { totalBytes } = await cacheFootprint(cacheDir);
            expect(totalBytes).toBeLessThanOrEqual(mockMaxBytes);
        });

        it("does not read the directory again for a file that it cannot remove", async () => {
            mockMaxEntries = 320;
            await seedFile(
                path.join(cacheDir, `${"d".repeat(64)}.1.old.img.tmp`),
                48 * HOUR_MS,
            );
            const original = fs.unlink;
            const unlink = jest
                .spyOn(fs, "unlink")
                .mockImplementation(async (target) => {
                    if (String(target).endsWith(".tmp")) {
                        throw new Error("permission denied");
                    }
                    return original(target);
                });
            const { store } = await startProcess();
            await store("first");

            const readdir = jest.spyOn(fs, "readdir");
            await store("second");
            await store("third");
            const scans = readdir.mock.calls.length;
            readdir.mockRestore();
            unlink.mockRestore();

            expect(scans).toBe(0);
        });

        it("removes abandoned files and leaves those of an active write", async () => {
            const key = "d".repeat(64);
            const abandoned = [
                path.join(cacheDir, `${key}.1.old.img.tmp`),
                cachePath("e".repeat(64), "meta"),
            ];
            const active = [
                path.join(cacheDir, `${key}.2.active.img.tmp`),
                cachePath(key, "meta"),
            ];
            for (const file of abandoned) await seedFile(file, 48 * HOUR_MS);
            for (const file of active) await seedFile(file, 0);
            const { store } = await startProcess();

            await store("cleanup");
            await waitFor(async () => {
                const left = await Promise.all(abandoned.map(exists));
                return left.every((present) => !present);
            });

            await expect(Promise.all(active.map(exists))).resolves.toEqual([
                true,
                true,
            ]);
        });
    });
});
