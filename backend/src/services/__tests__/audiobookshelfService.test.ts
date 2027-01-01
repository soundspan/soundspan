import { EventEmitter } from "events";
import { PassThrough, Readable } from "stream";

const logger = {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
logger.child.mockReturnValue(logger);
jest.mock("../../utils/logger", () => ({
    logger,
}));

const mockGetSystemSettings = jest.fn();
jest.mock("../../utils/systemSettings", () => ({
    getSystemSettings: (...args: any[]) => mockGetSystemSettings(...args),
}));

jest.mock("../../config", () => ({
    config: {
        get audiobookshelf() {
            const url = process.env.AUDIOBOOKSHELF_URL;
            const apiKey = process.env.AUDIOBOOKSHELF_API_KEY;
            return url && apiKey ? { url, apiKey } : undefined;
        },
    },
}));

const mockAxiosCreate = jest.fn();
jest.mock("axios", () => ({
    __esModule: true,
    default: {
        create: (...args: any[]) => mockAxiosCreate(...args),
    },
    create: (...args: any[]) => mockAxiosCreate(...args),
}));

import { audiobookshelfService } from "../audiobookshelf";
import { sendProgressToAudiobookshelf } from "../audiobookshelfProgress";

function createClient() {
    return {
        get: jest.fn(),
        head: jest.fn(),
        patch: jest.fn(),
    };
}

async function readStream(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

function createStreamLifecycle() {
    return {
        request: new EventEmitter(),
        response: new EventEmitter(),
    };
}

function expectStreamListeners(
    lifecycle: ReturnType<typeof createStreamLifecycle>,
    count: number,
) {
    expect(lifecycle.request.listenerCount("close")).toBe(count);
    expect(lifecycle.request.listenerCount("aborted")).toBe(count);
    expect(lifecycle.response.listenerCount("close")).toBe(count);
    expect(lifecycle.response.listenerCount("aborted")).toBe(count);
}

describe("audiobookshelf service behavior", () => {
    const originalEnv = process.env;

    beforeEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
        jest.clearAllMocks();
        process.env = { ...originalEnv };
        delete process.env.AUDIOBOOKSHELF_URL;
        delete process.env.AUDIOBOOKSHELF_API_KEY;

        const svc = audiobookshelfService as any;
        svc.client = null;
        svc.baseUrl = null;
        svc.apiKey = null;
        svc.initialized = false;
        svc.audiobookStreamMapCache?.clear();

        mockGetSystemSettings.mockResolvedValue(null);
    });

    afterAll(() => {
        process.env = originalEnv;
    });

    it("initializes from DB settings and lists libraries", async () => {
        const client = createClient();
        client.get.mockResolvedValue({ status: 200, data: { libraries: [] } });
        mockAxiosCreate.mockReturnValue(client);
        mockGetSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs.local/",
            audiobookshelfApiKey: "db-key",
        });

        await expect(audiobookshelfService.getLibraries()).resolves.toEqual([]);

        expect(mockAxiosCreate).toHaveBeenCalledWith({
            baseURL: "http://abs.local",
            headers: {
                Authorization: "Bearer db-key",
            },
            timeout: 30000,
        });
        expect(client.get).toHaveBeenCalledWith("/api/libraries");
    });

    it("falls back to env settings and propagates library request failures", async () => {
        const client = createClient();
        client.get.mockRejectedValueOnce(new Error("network down"));
        mockAxiosCreate.mockReturnValue(client);
        mockGetSystemSettings.mockRejectedValueOnce(
            new Error("db unavailable"),
        );
        process.env.AUDIOBOOKSHELF_URL = "http://env-abs/";
        process.env.AUDIOBOOKSHELF_API_KEY = "env-key";

        await expect(audiobookshelfService.getLibraries()).rejects.toThrow(
            "network down",
        );
        expect(mockAxiosCreate).toHaveBeenCalledWith({
            baseURL: "http://env-abs",
            headers: {
                Authorization: "Bearer env-key",
            },
            timeout: 30000,
        });
    });

    it("throws when Audiobookshelf is explicitly disabled", async () => {
        mockGetSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: false,
        });

        await expect(audiobookshelfService.getLibraries()).rejects.toThrow(
            "Audiobookshelf is disabled in settings",
        );
    });

    it("returns library and item data, and aggregates only book libraries", async () => {
        const client = createClient();
        mockAxiosCreate.mockReturnValue(client);
        mockGetSystemSettings.mockResolvedValueOnce({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs.local",
            audiobookshelfApiKey: "db-key",
        });

        client.get.mockImplementation(async (url: string) => {
            if (url === "/api/libraries") {
                return {
                    data: {
                        libraries: [
                            { id: "book-lib", mediaType: "book" },
                            { id: "pod-lib", mediaType: "podcast" },
                        ],
                    },
                };
            }
            if (url === "/api/libraries/book-lib/items") {
                return {
                    data: {
                        results: [
                            {
                                id: "book-1",
                                media: {
                                    metadata: {
                                        title: "Book 1",
                                        seriesName: "Series One",
                                    },
                                },
                            },
                        ],
                    },
                };
            }
            return { data: {} };
        });

        await expect(audiobookshelfService.getLibraries()).resolves.toEqual([
            { id: "book-lib", mediaType: "book" },
            { id: "pod-lib", mediaType: "podcast" },
        ]);
        await expect(audiobookshelfService.getAllAudiobooks()).resolves.toEqual(
            [
                {
                    id: "book-1",
                    media: {
                        metadata: {
                            title: "Book 1",
                            seriesName: "Series One",
                        },
                    },
                },
            ],
        );
    });

    it("marks a single-response limit=0 listing verified", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 1,
                    limit: 0,
                    page: 0,
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).resolves.toEqual({
            books: [{ id: "book-1", libraryId: "book-lib" }],
            verifiedCompleteLibraryIds: new Set(["book-lib"]),
        });
        expect(client.get).toHaveBeenNthCalledWith(
            2,
            "/api/libraries/book-lib/items",
            { params: { limit: 0 } },
        );
    });

    it("marks a multi-page listing unverified when the stability total drifts", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 0,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-2", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 1,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 3,
                    limit: 1,
                    page: 0,
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).resolves.toEqual({
            books: [
                { id: "book-1", libraryId: "book-lib" },
                { id: "book-2", libraryId: "book-lib" },
            ],
            verifiedCompleteLibraryIds: new Set(),
        });
    });

    it("marks a stable multi-page listing verified after rechecking page zero", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 0,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-2", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 1,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 0,
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).resolves.toEqual({
            books: [
                { id: "book-1", libraryId: "book-lib" },
                { id: "book-2", libraryId: "book-lib" },
            ],
            verifiedCompleteLibraryIds: new Set(["book-lib"]),
        });
        expect(client.get).toHaveBeenLastCalledWith(
            "/api/libraries/book-lib/items",
            { params: { limit: 1, page: 0 } },
        );
    });

    it("rejects a library listing whose unique id count is below total", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 10,
                    page: 0,
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).rejects.toThrow(
            "Audiobookshelf returned an incomplete library items response",
        );
    });

    it("deduplicates page items by id and rejects when duplicates hide a missing item", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 0,
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                    total: 2,
                    limit: 1,
                    page: 1,
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).rejects.toThrow(
            "Audiobookshelf returned an incomplete library items response",
        );
    });

    it("syncs an unpaginated listing without total but excludes it from pruning", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get
            .mockResolvedValueOnce({
                data: {
                    libraries: [{ id: "book-lib", mediaType: "book" }],
                },
            })
            .mockResolvedValueOnce({
                data: {
                    results: [{ id: "book-1", libraryId: "book-lib" }],
                },
            });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).resolves.toEqual({
            books: [{ id: "book-1", libraryId: "book-lib" }],
            verifiedCompleteLibraryIds: new Set(),
        });
    });

    it("rejects an incomplete listing that has no usable page limit", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get.mockResolvedValueOnce({
            data: { libraries: [{ id: "book-lib", mediaType: "book" }] },
        });
        client.get.mockResolvedValueOnce({
            data: {
                results: [{ id: "book-1" }],
                total: 2,
                limit: 0,
                page: 0,
            },
        });

        await expect(
            audiobookshelfService.getAudiobookListing(),
        ).rejects.toThrow(
            "Audiobookshelf returned an incomplete library items response",
        );
        expect(client.get).toHaveBeenCalledTimes(2);
    });

    it("rejects a malformed libraries response", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get.mockResolvedValueOnce({ data: {} });

        await expect(audiobookshelfService.getLibraries()).rejects.toThrow(
            "Audiobookshelf returned a malformed libraries response",
        );
    });

    it("rejects a malformed item response while aggregating book libraries", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        client.get.mockImplementation(async (url: string) => {
            if (url === "/api/libraries") {
                return {
                    data: {
                        libraries: [
                            { id: "healthy-lib", mediaType: "book" },
                            { id: "malformed-lib", mediaType: "book" },
                        ],
                    },
                };
            }
            if (url === "/api/libraries/healthy-lib/items") {
                return { data: { results: [{ id: "healthy-book" }] } };
            }
            return { data: {} };
        });

        await expect(audiobookshelfService.getAllAudiobooks()).rejects.toThrow(
            "Audiobookshelf returned a malformed library items response",
        );
    });

    /** A client made from saved settings, as the progress write needs. */
    function savedClient() {
        const client = createClient();
        mockAxiosCreate.mockReturnValue(client);
        mockGetSystemSettings.mockResolvedValue({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs.local",
            audiobookshelfApiKey: "test-key",
        });
        return client;
    }

    it("fetches an audiobook and updates progress", async () => {
        const client = savedClient();

        client.get.mockResolvedValueOnce({ data: { id: "book-1" } });
        client.patch.mockResolvedValueOnce({ data: { ok: true } });

        await expect(
            audiobookshelfService.getAudiobook("book-1"),
        ).resolves.toEqual({
            id: "book-1",
        });
        await expect(
            audiobookshelfService.updateProgress("book-1", 120, 3600, true),
        ).resolves.toEqual({ ok: true });
        expect(client.patch).toHaveBeenCalledWith("/api/me/progress/book-1", {
            currentTime: 120,
            duration: 3600,
            isFinished: true,
        });
    });

    function searchClient(libraries = [{ id: "books", mediaType: "book" }]) {
        const client = savedClient();
        client.get.mockResolvedValueOnce({ data: { libraries } });
        return client;
    }

    function bookHit(id = "item-1", libraryId = "books") {
        return {
            libraryItem: {
                id,
                libraryId,
                mediaType: "book",
                path: "/private/book",
                media: {
                    id: "media-id",
                    duration: 12,
                    coverPath: "/private/cover.jpg",
                    metadata: {
                        title: "Orbit Marker",
                        authorName: "Test Author",
                        narratorName: "Reader",
                        description: "Test description",
                        genres: ["Space"],
                        series: [{ name: "Voyage", sequence: "2" }],
                    },
                },
            },
        };
    }

    it("searches the key's book libraries and exposes only audiobook list fields", async () => {
        const client = searchClient([
            { id: "books", mediaType: "book" },
            { id: "podcasts", mediaType: "podcast" },
            { id: "more", mediaType: "book" },
        ]);
        client.get
            .mockResolvedValueOnce({
                data: { book: [bookHit()], authors: [{}] },
            })
            .mockResolvedValueOnce({
                data: { book: [bookHit("item-2", "more")] },
            });
        const results =
            await audiobookshelfService.searchAudiobooks("Orbit & #1");
        expect(client.get.mock.calls.map(([path]) => path)).toEqual([
            "/api/libraries",
            "/api/libraries/books/search?q=Orbit%20%26%20%231",
            "/api/libraries/more/search?q=Orbit%20%26%20%231",
        ]);
        const options = client.get.mock.calls.map(([, config]) => config);
        expect(options[0].signal).toBeInstanceOf(AbortSignal);
        for (const option of options) {
            expect(option.signal).toBe(options[0].signal);
            expect(option.maxRedirects).toBe(0);
        }
        expect(results).toEqual([
            {
                id: "item-1",
                title: "Orbit Marker",
                author: "Test Author",
                narrator: "Reader",
                description: "Test description",
                genres: ["Space"],
                libraryId: "books",
                coverUrl: "/audiobooks/item-1/cover",
                duration: 12,
                series: { name: "Voyage", sequence: "2" },
                progress: null,
            },
            expect.objectContaining({ id: "item-2", libraryId: "more" }),
        ]);
    });

    it("returns an empty list when there are no accessible book libraries", async () => {
        const client = searchClient([]);
        await expect(
            audiobookshelfService.searchAudiobooks("Orbit"),
        ).resolves.toEqual([]);
        expect(client.get).toHaveBeenCalledTimes(1);
    });

    it("ignores related author matches when the book list is empty", async () => {
        searchClient().get.mockResolvedValueOnce({
            data: { book: [], authors: [{ name: "Orbit" }] },
        });
        await expect(
            audiobookshelfService.searchAudiobooks("Orbit"),
        ).resolves.toEqual([]);
    });

    it.each([
        { book: [bookHit("item", "another")] },
        { book: [bookHit("../invalid")] },
        { book: [{ id: "metadata-only" }] },
        {},
    ])("rejects malformed or out-of-library hits %#", async (data) => {
        searchClient().get.mockResolvedValueOnce({ data });
        await expect(
            audiobookshelfService.searchAudiobooks("Orbit"),
        ).rejects.toThrow("Invalid Audiobookshelf search response");
    });

    it("fails a partial search without leaking upstream errors", async () => {
        const client = searchClient([
            { id: "books", mediaType: "book" },
            { id: "other", mediaType: "book" },
        ]);
        client.get
            .mockResolvedValueOnce({ data: { book: [bookHit()] } })
            .mockRejectedValueOnce(new Error("private upstream details"));
        await expect(
            audiobookshelfService.searchAudiobooks("Orbit"),
        ).rejects.toThrow("Audiobookshelf search failed");
    });

    it("sends progress with the key that was saved together with its owner", async () => {
        const client = savedClient();
        const saved = (owner: string, key: string) => ({
            audiobookshelfEnabled: true,
            audiobookshelfUrl: "http://abs.local",
            audiobookshelfApiKey: key,
            audiobookshelfProgressUserId: owner,
        });
        // An admin replaces the key and its owner right after the first read.
        mockGetSystemSettings
            .mockResolvedValueOnce(saved("first", "first-key"))
            .mockResolvedValue(saved("second", "second-key"));

        await sendProgressToAudiobookshelf("first", "book-1", {
            currentTime: 1,
            duration: 2,
            isFinished: false,
        });

        expect(client.patch).toHaveBeenCalledTimes(1);
        expect(mockAxiosCreate.mock.calls[0][0].headers).toEqual({
            Authorization: "Bearer first-key",
        });
    });

    it("keeps an audiobook id inside one path segment", async () => {
        const client = savedClient();
        client.get.mockResolvedValueOnce({ data: {} });
        client.patch.mockResolvedValueOnce({ data: {} });

        await audiobookshelfService.getAudiobook("../../me?x=1#y");
        await audiobookshelfService.updateProgress("../users", 1, 2);

        expect(client.get).toHaveBeenCalledWith(
            "/api/items/..%2F..%2Fme%3Fx%3D1%23y?expanded=1",
        );
        expect(client.patch).toHaveBeenCalledWith(
            "/api/me/progress/..%2Fusers",
            { currentTime: 1, duration: 2, isFinished: false },
        );
    });

    it.each(["", ".", ".."])(
        "rejects the audiobook id %p before any request",
        async (id) => {
            const client = createClient();
            const svc = audiobookshelfService as any;
            svc.client = client;
            svc.baseUrl = "http://abs.local";
            svc.initialized = true;

            await expect(
                audiobookshelfService.getAudiobook(id),
            ).rejects.toThrow("Invalid Audiobookshelf item id");
            await expect(
                audiobookshelfService.updateProgress(id, 1, 2),
            ).rejects.toThrow("Invalid Audiobookshelf item id");

            expect(client.get).not.toHaveBeenCalled();
            expect(client.patch).not.toHaveBeenCalled();
        },
    );

    it("streams audiobooks with range support and validates track availability", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;

        const getAudiobookSpy = jest.spyOn(
            audiobookshelfService,
            "getAudiobook",
        );
        getAudiobookSpy.mockResolvedValueOnce({
            media: {
                tracks: [
                    {
                        contentUrl: "/api/items/book-1/file/123",
                        mimeType: "audio/mpeg",
                        metadata: { size: 1000 },
                    },
                ],
            },
        } as any);
        client.get.mockResolvedValueOnce({
            data: Readable.from([Buffer.alloc(100)]),
            headers: { "content-type": "audio/mpeg" },
            status: 206,
        });

        const streamed = await audiobookshelfService.streamAudiobook(
            "book-1",
            "bytes=0-99",
        );
        expect(streamed.status).toBe(206);
        expect(client.get).toHaveBeenCalledWith("/api/items/book-1/file/123", {
            allowAbsoluteUrls: false,
            responseType: "stream",
            timeout: 30000,
            signal: expect.any(AbortSignal),
            headers: {
                Range: "bytes=0-99",
            },
            validateStatus: expect.any(Function),
        });

        getAudiobookSpy.mockResolvedValueOnce({ media: { tracks: [] } } as any);
        await expect(
            audiobookshelfService.streamAudiobook("book-2"),
        ).rejects.toThrow("No audio track found for this audiobook");
    });

    it("streams every audiobook file in order with exact full-response headers", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book/file/1",
                            mimeType: "audio/mpeg",
                            metadata: { size: 5 },
                        },
                        {
                            contentUrl: "/api/items/book/file/2",
                            mimeType: "audio/mpeg",
                            metadata: { size: 4 },
                        },
                        {
                            contentUrl: "/api/items/book/file/3",
                            mimeType: "audio/mpeg",
                            metadata: { size: 5 },
                        },
                    ],
                },
            } as any,
        );
        const bodies = new Map([
            ["/api/items/book/file/1", "alpha"],
            ["/api/items/book/file/2", "beta"],
            ["/api/items/book/file/3", "gamma"],
        ]);
        client.get.mockImplementation(async (path: string) => ({
            data: Readable.from([Buffer.from(bodies.get(path) ?? "")]),
            headers: { "content-type": "audio/mpeg" },
            status: 200,
        }));

        const result = await audiobookshelfService.streamAudiobook("book-1");

        await expect(readStream(result.stream)).resolves.toEqual(
            Buffer.from("alphabetagamma"),
        );
        expect(result).toEqual(
            expect.objectContaining({
                status: 200,
                headers: expect.objectContaining({
                    "content-type": "audio/mpeg",
                    "content-length": "14",
                    "accept-ranges": "bytes",
                }),
            }),
        );
        expect(client.head).not.toHaveBeenCalled();
        expect(client.get).toHaveBeenCalledTimes(3);
    });

    it("streams a cross-file range byte-exact with concatenated range headers", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: ["abcde", "fghij", "klmno"].map((_, index) => ({
                        contentUrl: `/api/items/book/file/${index + 1}`,
                        mimeType: "audio/mpeg",
                        metadata: { size: 5 },
                    })),
                },
            } as any,
        );
        const bodies = ["abcde", "fghij", "klmno"];
        client.get.mockImplementation(
            async (
                path: string,
                options: { headers?: Record<string, string> },
            ) => {
                const fileIndex = Number(path.at(-1)) - 1;
                const body = bodies[fileIndex] ?? "";
                const range = options.headers?.Range;
                const match = range ? /^bytes=(\d+)-(\d+)$/.exec(range) : null;
                const selected = match
                    ? body.slice(Number(match[1]), Number(match[2]) + 1)
                    : body;
                return {
                    data: Readable.from([Buffer.from(selected)]),
                    headers: { "content-type": "audio/mpeg" },
                    status: range ? 206 : 200,
                };
            },
        );

        const result = await audiobookshelfService.streamAudiobook(
            "book-1",
            "bytes=3-11",
        );

        await expect(readStream(result.stream)).resolves.toEqual(
            Buffer.from("defghijkl"),
        );
        expect(result.status).toBe(206);
        expect(result.headers).toEqual(
            expect.objectContaining({
                "content-range": "bytes 3-11/15",
                "content-length": "9",
                "accept-ranges": "bytes",
            }),
        );
        expect(
            client.get.mock.calls.map(([, options]) => options.headers),
        ).toEqual([{ Range: "bytes=3-4" }, {}, { Range: "bytes=0-1" }]);
    });

    it("keeps the first file content type and warns about a mixed container", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: ["audio/mpeg", "audio/flac"].map(
                        (mimeType, index) => ({
                            contentUrl: `/api/items/book/file/${index + 1}`,
                            mimeType,
                            metadata: { size: 1 },
                        }),
                    ),
                },
            } as any,
        );
        client.get.mockImplementation(async (path: string) => ({
            data: Readable.from([Buffer.from("x")]),
            headers: {
                "content-type": path.endsWith("/1")
                    ? "audio/mpeg"
                    : "audio/flac",
            },
            status: 200,
        }));

        const result = await audiobookshelfService.streamAudiobook("book-1");
        await readStream(result.stream);

        expect(result.headers["content-type"]).toBe("audio/mpeg");
        expect(logger.child).toHaveBeenCalledWith("AudiobookStream");
        expect(logger.warn).toHaveBeenCalledWith(
            "Audiobook track content type differs from the first file",
            expect.objectContaining({
                firstContentType: "audio/mpeg",
                trackContentType: "audio/flac",
                fileIndex: 1,
            }),
        );
    });

    it("returns 416 without opening a file when a range is out of bounds", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book/file/1",
                            mimeType: "audio/mpeg",
                            metadata: { size: 5 },
                        },
                    ],
                },
            } as any,
        );

        const result = await audiobookshelfService.streamAudiobook(
            "book-1",
            "bytes=5-",
        );

        await expect(readStream(result.stream)).resolves.toEqual(
            Buffer.alloc(0),
        );
        expect(result.status).toBe(416);
        expect(result.headers).toEqual(
            expect.objectContaining({
                "content-range": "bytes */5",
                "content-length": "0",
                "accept-ranges": "bytes",
            }),
        );
        expect(client.get).not.toHaveBeenCalled();
    });

    it("aborts the active upstream file when the client disconnects", async () => {
        const client = createClient();
        const lifecycle = createStreamLifecycle();
        const upstream = new PassThrough();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book/file/1",
                            mimeType: "audio/mpeg",
                            metadata: { size: 5 },
                        },
                    ],
                },
            } as any,
        );
        let upstreamSignal: AbortSignal | undefined;
        client.get.mockImplementationOnce(
            async (_path: string, options: { signal: AbortSignal }) => {
                upstreamSignal = options.signal;
                return {
                    data: upstream,
                    headers: { "content-type": "audio/mpeg" },
                    status: 200,
                };
            },
        );
        const abortSpy = jest.spyOn(AbortController.prototype, "abort");

        const result = await audiobookshelfService.streamAudiobook(
            "book-1",
            undefined,
            lifecycle,
        );
        const reading = readStream(result.stream).catch(() => Buffer.alloc(0));
        lifecycle.response.emit("close");
        await reading;

        expect(upstreamSignal?.aborted).toBe(true);
        expect(abortSpy).toHaveBeenCalled();
        expect(upstream.destroyed).toBe(true);
    });

    it("caches HEAD-derived track sizes per book and invalidates on file-list change", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;
        const firstPayload = {
            media: {
                tracks: [1, 2].map((index) => ({
                    contentUrl: `/api/items/book/file/${index}`,
                    mimeType: "audio/mpeg",
                })),
            },
        };
        jest.spyOn(audiobookshelfService, "getAudiobook")
            .mockResolvedValueOnce(firstPayload as any)
            .mockResolvedValueOnce(firstPayload as any)
            .mockResolvedValueOnce({
                media: {
                    tracks: [
                        ...firstPayload.media.tracks,
                        {
                            contentUrl: "/api/items/book/file/3",
                            mimeType: "audio/mpeg",
                        },
                    ],
                },
            } as any);
        client.head.mockResolvedValue({
            headers: {
                "content-length": "5",
                "content-type": "audio/mpeg",
            },
        });
        client.get.mockImplementation(async () => ({
            data: Readable.from([Buffer.from("12345")]),
            headers: { "content-type": "audio/mpeg" },
            status: 200,
        }));

        await readStream(
            (await audiobookshelfService.streamAudiobook("book-1")).stream,
        );
        await readStream(
            (await audiobookshelfService.streamAudiobook("book-1")).stream,
        );
        expect(client.head).toHaveBeenCalledTimes(2);

        await readStream(
            (await audiobookshelfService.streamAudiobook("book-1")).stream,
        );
        expect(client.head).toHaveBeenCalledTimes(5);
    });

    it.each(["close", "aborted"] as const)(
        "aborts stream acquisition when the lifecycle request emits %s",
        async (disconnectEvent) => {
            const client = createClient();
            const lifecycle = createStreamLifecycle();
            const svc = audiobookshelfService as any;
            svc.client = client;
            svc.baseUrl = "http://abs.local";
            svc.initialized = true;

            jest.spyOn(
                audiobookshelfService,
                "getAudiobook",
            ).mockResolvedValueOnce({
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book-1/file/123",
                            mimeType: "audio/mpeg",
                            metadata: { size: 100 },
                        },
                    ],
                },
            } as any);
            client.get.mockImplementationOnce(
                (_url: string, options: { signal: AbortSignal }) =>
                    new Promise((_resolve, reject) => {
                        if (options.signal.aborted) {
                            reject(options.signal.reason);
                            return;
                        }
                        options.signal.addEventListener(
                            "abort",
                            () => reject(options.signal.reason),
                            { once: true },
                        );
                    }),
            );
            const abortSpy = jest.spyOn(AbortController.prototype, "abort");

            const acquisition = audiobookshelfService.streamAudiobook(
                "book-1",
                undefined,
                lifecycle,
            );
            await Promise.resolve();
            expectStreamListeners(lifecycle, 1);

            const rejectedAcquisition = expect(acquisition).rejects.toThrow(
                "Client disconnected",
            );
            lifecycle.request.emit(disconnectEvent);

            await rejectedAcquisition;
            expect(abortSpy).toHaveBeenCalled();
            expectStreamListeners(lifecycle, 0);
        },
    );

    it.each([
        "https://evil.example/audio.mp3",
        "//evil.example/audio.mp3",
        "http://user:password@abs.local/audio.mp3",
        "file:///etc/passwd",
    ])("rejects an unsafe audiobook content URL: %s", async (contentUrl) => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;

        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl,
                            mimeType: "audio/mpeg",
                            metadata: { size: 100 },
                        },
                    ],
                },
            } as any,
        );

        await expect(
            audiobookshelfService.streamAudiobook("book-1"),
        ).rejects.toThrow("Audiobookshelf returned an unsafe audio track URL");
        expect(client.get).not.toHaveBeenCalled();
    });

    it("allows an absolute same-origin audiobook content URL", async () => {
        const client = createClient();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;

        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl:
                                "http://abs.local/api/items/book-1/file/123?token=track",
                            mimeType: "audio/mpeg",
                            metadata: { size: 100 },
                        },
                    ],
                },
            } as any,
        );
        client.get.mockResolvedValueOnce({
            data: Readable.from([Buffer.alloc(100)]),
            headers: { "content-type": "audio/mpeg" },
            status: 200,
        });

        await expect(
            audiobookshelfService.streamAudiobook("book-1"),
        ).resolves.toEqual(expect.objectContaining({ status: 200 }));
        expect(client.get).toHaveBeenCalledWith(
            "/api/items/book-1/file/123?token=track",
            expect.objectContaining({ allowAbsoluteUrls: false }),
        );
    });

    it("aborts stream acquisition when the header deadline expires", async () => {
        jest.useFakeTimers();
        const client = createClient();
        const lifecycle = createStreamLifecycle();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;

        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book-1/file/123",
                            mimeType: "audio/mpeg",
                            metadata: { size: 100 },
                        },
                    ],
                },
            } as any,
        );
        client.get.mockImplementationOnce(
            (_url: string, options: { signal: AbortSignal }) =>
                new Promise((_resolve, reject) => {
                    if (options.signal.aborted) {
                        reject(options.signal.reason);
                        return;
                    }
                    options.signal.addEventListener(
                        "abort",
                        () => reject(options.signal.reason),
                        { once: true },
                    );
                }),
        );
        const abortSpy = jest.spyOn(AbortController.prototype, "abort");

        const acquisition = audiobookshelfService.streamAudiobook(
            "book-1",
            undefined,
            lifecycle,
        );
        await Promise.resolve();
        const rejectedAcquisition = expect(acquisition).rejects.toThrow(
            "Audiobookshelf stream headers timed out after 30000ms",
        );
        await jest.advanceTimersByTimeAsync(30_000);

        await rejectedAcquisition;
        expect(abortSpy).toHaveBeenCalledTimes(1);
        expectStreamListeners(lifecycle, 0);
    });

    it("keeps disconnect listeners until the connected stream finishes", async () => {
        const client = createClient();
        const lifecycle = createStreamLifecycle();
        const svc = audiobookshelfService as any;
        svc.client = client;
        svc.baseUrl = "http://abs.local";
        svc.initialized = true;

        jest.spyOn(audiobookshelfService, "getAudiobook").mockResolvedValueOnce(
            {
                media: {
                    tracks: [
                        {
                            contentUrl: "/api/items/book-1/file/123",
                            mimeType: "audio/mpeg",
                            metadata: { size: 4 },
                        },
                    ],
                },
            } as any,
        );
        const upstream = Readable.from([Buffer.from("book")]);
        client.get.mockResolvedValueOnce({
            data: upstream,
            headers: { "content-type": "audio/mpeg" },
            status: 200,
        });
        const abortSpy = jest.spyOn(AbortController.prototype, "abort");

        const result = await audiobookshelfService.streamAudiobook(
            "book-1",
            undefined,
            lifecycle,
        );

        expect(result.status).toBe(200);
        expectStreamListeners(lifecycle, 1);
        await expect(readStream(result.stream)).resolves.toEqual(
            Buffer.from("book"),
        );
        expect(abortSpy).not.toHaveBeenCalled();
        expectStreamListeners(lifecycle, 0);
    });
});
