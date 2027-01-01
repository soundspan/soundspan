import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { inspect } from "node:util";

const mockParseString = jest.fn();
const mockAxiosGet = jest.fn();

// parseFeed DNS-resolves the feed URL and every redirect hop (SSRF guard).
// Resolve all hosts to a fixed public IP so the suite never depends on real
// DNS (blocked literals like 10.0.0.5 are string-rejected before resolution).
jest.mock("dns/promises", () => ({
    lookup: jest
        .fn()
        .mockResolvedValue([{ address: "93.184.216.34", family: 4 }]),
}));

jest.mock("rss-parser", () =>
    jest.fn().mockImplementation(() => ({
        parseString: mockParseString,
    })),
);

jest.mock("axios", () => ({
    __esModule: true,
    default: {
        get: (...args: unknown[]) => mockAxiosGet(...args),
        isAxiosError: (error: unknown) =>
            Boolean((error as { isAxiosError?: boolean })?.isAxiosError),
    },
}));

const mockLogger = {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
};
mockLogger.child.mockReturnValue(mockLogger);

jest.mock("../../utils/logger", () => ({
    logger: mockLogger,
}));

import { rssParserService, RSSFeedNotModifiedError } from "../rssParser";

function mockFeedResponse(
    feed: Record<string, unknown>,
    headers: Record<string, string> = {},
) {
    mockAxiosGet.mockResolvedValueOnce({
        status: 200,
        headers,
        data: "<rss />",
    });
    mockParseString.mockResolvedValueOnce(feed);
}

describe("rssParserService", () => {
    beforeEach(() => {
        mockParseString.mockReset();
        mockAxiosGet.mockReset();
        mockLogger.debug.mockReset();
        mockLogger.warn.mockReset();
        mockLogger.error.mockReset();
        mockLogger.child.mockClear();
    });

    it("parses feed metadata and episode fields for success cases", async () => {
        mockFeedResponse(
            {
                title: "Tech Talks",
                author: "Feed Author",
                description: "Weekly tech interviews",
                language: "en-US",
                link: "https://podcasts.apple.com/us/podcast/tech-talks/id123456789",
                itunesAuthor: "iTunes Author",
                itunesImage: "https://img.example.com/podcast.jpg",
                itunesExplicit: "yes",
                items: [
                    {
                        guid: "ep-1",
                        title: "Episode 1",
                        content: "Long form notes",
                        enclosure: {
                            url: "https://cdn.example.com/ep1.mp3",
                            type: "audio/mpeg",
                            length: "2048",
                        },
                        itunesDuration: "01:02:03",
                        itunesEpisode: "8",
                        itunesSeason: "2",
                        itunesImage: {
                            href: "https://img.example.com/ep1.jpg",
                        },
                        pubDate: "2025-01-01T10:00:00.000Z",
                    },
                    {
                        link: "https://example.com/e2",
                        title: "Episode 2",
                        contentSnippet: "Short snippet",
                        enclosure: {
                            url: "https://cdn.example.com/ep2.m4a",
                            type: "audio/x-m4a",
                        },
                        itunesDuration: "3600",
                    },
                    {
                        title: "Episode 3",
                        enclosure: {
                            url: "https://cdn.example.com/ep3.mp3",
                            type: "audio/mpeg",
                        },
                        itunesDuration: "12:34",
                    },
                    {
                        title: "Episode 4",
                        enclosure: {
                            url: "https://cdn.example.com/ep4.mp3",
                            type: "audio/mpeg",
                        },
                        itunesDuration: "090",
                    },
                    {
                        title: "Episode 5",
                        enclosure: {
                            url: "https://cdn.example.com/ep5.mp3",
                            type: "audio/mpeg",
                        },
                    },
                ],
            },
            {
                etag: "etag-tech-talks",
                "last-modified": "Sat, 01 Mar 2025 10:00:00 GMT",
            },
        );

        const result = await rssParserService.parseFeed(
            "https://example.com/feed.xml",
        );

        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://example.com/feed.xml",
            expect.objectContaining({
                responseType: "stream",
                headers: expect.objectContaining({
                    Accept: "application/rss+xml",
                    "User-Agent": "rss-parser",
                }),
            }),
        );
        expect(mockParseString).toHaveBeenCalledWith("<rss />");
        expect(result.podcast).toEqual({
            title: "Tech Talks",
            author: "iTunes Author",
            description: "Weekly tech interviews",
            imageUrl: "https://img.example.com/podcast.jpg",
            language: "en-US",
            explicit: true,
            itunesId: "123456789",
        });
        expect(result.feedMetadata).toEqual({
            etag: "etag-tech-talks",
            lastModified: "Sat, 01 Mar 2025 10:00:00 GMT",
        });

        expect(result.episodes).toHaveLength(5);

        const [ep1, ep2, ep3, ep4, ep5] = result.episodes;

        expect(ep1).toEqual(
            expect.objectContaining({
                guid: "ep-1",
                title: "Episode 1",
                description: "Long form notes",
                audioUrl: "https://cdn.example.com/ep1.mp3",
                duration: 3723,
                episodeNumber: 8,
                season: 2,
                imageUrl: "https://img.example.com/ep1.jpg",
                fileSize: 2048,
                mimeType: "audio/mpeg",
            }),
        );
        expect(ep1.publishedAt.toISOString()).toBe("2025-01-01T10:00:00.000Z");

        expect(ep2).toEqual(
            expect.objectContaining({
                guid: "https://example.com/e2",
                description: "Short snippet",
                duration: 3600,
                imageUrl: "https://img.example.com/podcast.jpg",
                fileSize: undefined,
                mimeType: "audio/x-m4a",
            }),
        );
        expect(ep2.publishedAt).toBeInstanceOf(Date);
        expect(ep3.duration).toBe(754);
        expect(ep4.duration).toBe(0);
        expect(ep5.duration).toBe(0);
    });

    it("filters items without playable enclosures and preserves audio mime-type fallback checks", async () => {
        mockFeedResponse({
            title: "Feed With Mixed Enclosures",
            author: "Feed Author",
            link: "https://example.com/no-itunes-id",
            image: {
                url: "https://images.example.com/podcast/id987654321/cover.jpg",
            },
            itunesExplicit: "clean",
            items: [
                {
                    title: "No enclosure",
                },
                {
                    title: "Video only enclosure",
                    enclosure: {
                        url: "https://cdn.example.com/video.mp4",
                        type: "video/mp4",
                    },
                },
                {
                    title: "Audio from enclosures array",
                    enclosure: {
                        url: "https://cdn.example.com/not-audio.bin",
                        type: "application/octet-stream",
                    },
                    enclosures: [
                        {
                            url: "https://cdn.example.com/fallback.mp3",
                            type: "application/octet-stream+mp3",
                            length: "4096",
                        },
                    ],
                    itunesDuration: "45",
                },
                {
                    title: "Still invalid",
                    enclosures: [
                        {
                            url: "https://cdn.example.com/no-type.mp3",
                        },
                        {
                            url: "",
                            type: "audio/mpeg",
                        },
                    ],
                },
                {
                    title: "MPEG marker accepted",
                    enclosure: {
                        url: "https://cdn.example.com/stream1",
                        type: "application/mpeg",
                    },
                },
                {
                    title: "M4A marker accepted",
                    enclosure: {
                        url: "https://cdn.example.com/stream2",
                        type: "video/m4a",
                    },
                },
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/mixed-enclosures.xml",
        );

        expect(result.podcast.explicit).toBe(false);
        expect(result.podcast.itunesId).toBe("987654321");
        expect(result.episodes).toHaveLength(4);
        expect(result.episodes.map((episode) => episode.audioUrl)).toEqual([
            "https://cdn.example.com/video.mp4",
            "https://cdn.example.com/fallback.mp3",
            "https://cdn.example.com/stream1",
            "https://cdn.example.com/stream2",
        ]);
        expect(result.episodes[0].mimeType).toBe("video/mp4");
        expect(result.episodes[1].duration).toBe(45);
        expect(result.episodes[1].fileSize).toBe(4096);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
    });

    it("accepts supported video enclosures, normalizes types, and prefers audio", async () => {
        mockFeedResponse({
            title: "Video Podcast",
            items: [
                {
                    title: "MP4 episode",
                    enclosure: {
                        url: "https://cdn.example.com/episode.mp4",
                        type: "video/mp4",
                    },
                },
                {
                    title: "WebM episode",
                    enclosure: {
                        url: "https://cdn.example.com/episode.webm",
                        type: "video/webm",
                    },
                },
                {
                    title: "M4V episode",
                    enclosure: {
                        url: "https://cdn.example.com/episode.m4v",
                        type: "video/x-m4v",
                    },
                },
                {
                    title: "Normalized MP4 episode",
                    enclosure: {
                        url: "https://cdn.example.com/normalized.mp4",
                        type: 'Video/MP4; codecs="avc1"',
                    },
                },
                {
                    title: "Audio wins",
                    enclosure: {
                        url: "https://cdn.example.com/video-first.mp4",
                        type: "video/mp4",
                    },
                    enclosures: [
                        {
                            url: "https://cdn.example.com/audio-second.mp3",
                            type: 'audio/MPEG; codecs="mp3"',
                        },
                    ],
                },
                {
                    title: "QuickTime is unsupported",
                    enclosure: {
                        url: "https://cdn.example.com/episode.mov",
                        type: "video/quicktime",
                    },
                },
                {
                    title: "Missing type is unsupported",
                    enclosure: {
                        url: "https://cdn.example.com/no-type.mp4",
                    },
                },
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/video-podcast.xml",
        );

        expect(
            result.episodes.map(({ audioUrl, mimeType }) => ({
                audioUrl,
                mimeType,
            })),
        ).toEqual([
            {
                audioUrl: "https://cdn.example.com/episode.mp4",
                mimeType: "video/mp4",
            },
            {
                audioUrl: "https://cdn.example.com/episode.webm",
                mimeType: "video/webm",
            },
            {
                audioUrl: "https://cdn.example.com/episode.m4v",
                mimeType: "video/x-m4v",
            },
            {
                audioUrl: "https://cdn.example.com/normalized.mp4",
                mimeType: "video/mp4",
            },
            {
                audioUrl: "https://cdn.example.com/audio-second.mp3",
                mimeType: "audio/mpeg",
            },
        ]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        expect(mockLogger.warn.mock.calls).toEqual([
            ["Skipping episode without playable media"],
            ["Skipping episode without playable media"],
        ]);
        expect(
            mockLogger.debug.mock.calls.filter(
                ([message]) => message === "Parsed video podcast episodes",
            ),
        ).toEqual([
            ["Parsed video podcast episodes", { videoEpisodeCount: 4 }],
        ]);
    });

    it("extracts image urls from feed and item variants and falls back to podcast image", async () => {
        mockFeedResponse({
            title: "Image Variant Podcast",
            itunesAuthor: "Image Tester",
            itunesImage: {
                $: {
                    href: "https://img.example.com/feed-from-dollar.jpg",
                },
            },
            itunesExplicit: "explicit",
            items: [
                {
                    title: "Item iTunes image string",
                    enclosure: {
                        url: "https://cdn.example.com/1.mp3",
                        type: "audio/mpeg",
                    },
                    itunesImage: "https://img.example.com/item-1.jpg",
                },
                {
                    title: "Item iTunes image href",
                    enclosure: {
                        url: "https://cdn.example.com/2.mp3",
                        type: "audio/mpeg",
                    },
                    itunesImage: {
                        href: "https://img.example.com/item-2.jpg",
                    },
                },
                {
                    title: "Item iTunes image $.href",
                    enclosure: {
                        url: "https://cdn.example.com/3.mp3",
                        type: "audio/mpeg",
                    },
                    itunesImage: {
                        $: {
                            href: "https://img.example.com/item-3.jpg",
                        },
                    },
                },
                {
                    title: "Item image string",
                    enclosure: {
                        url: "https://cdn.example.com/4.mp3",
                        type: "audio/mpeg",
                    },
                    image: "https://img.example.com/item-4.jpg",
                },
                {
                    title: "Item image url",
                    enclosure: {
                        url: "https://cdn.example.com/5.mp3",
                        type: "audio/mpeg",
                    },
                    image: {
                        url: "https://img.example.com/item-5.jpg",
                    },
                },
                {
                    title: "No item image",
                    enclosure: {
                        url: "https://cdn.example.com/6.mp3",
                        type: "audio/mpeg",
                    },
                },
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/image-variants.xml",
        );

        expect(result.podcast.imageUrl).toBe(
            "https://img.example.com/feed-from-dollar.jpg",
        );
        expect(result.podcast.explicit).toBe(true);
        expect(result.episodes.map((episode) => episode.imageUrl)).toEqual([
            "https://img.example.com/item-1.jpg",
            "https://img.example.com/item-2.jpg",
            "https://img.example.com/item-3.jpg",
            "https://img.example.com/item-4.jpg",
            "https://img.example.com/item-5.jpg",
            "https://img.example.com/feed-from-dollar.jpg",
        ]);
    });

    it("supports feed image variants for itunes href objects and plain image strings", async () => {
        mockFeedResponse({
            title: "Feed iTunes href",
            itunesImage: {
                href: "https://img.example.com/feed-from-href.jpg",
            },
            itunesExplicit: "true",
            items: [
                {
                    title: "Episode A",
                    enclosure: {
                        url: "https://cdn.example.com/a.mp3",
                        type: "audio/mpeg",
                    },
                },
            ],
        });
        mockFeedResponse({
            title: "Feed image string",
            image: "https://img.example.com/feed-from-string.jpg",
            items: [
                {
                    title: "Episode B",
                    enclosure: {
                        url: "https://cdn.example.com/b.mp3",
                        type: "audio/mpeg",
                    },
                },
            ],
        });

        const hrefImageFeed = await rssParserService.parseFeed(
            "https://example.com/feed-itunes-href.xml",
        );
        const plainImageFeed = await rssParserService.parseFeed(
            "https://example.com/feed-image-string.xml",
        );

        expect(hrefImageFeed.podcast.imageUrl).toBe(
            "https://img.example.com/feed-from-href.jpg",
        );
        expect(hrefImageFeed.podcast.explicit).toBe(true);
        expect(hrefImageFeed.episodes[0].imageUrl).toBe(
            "https://img.example.com/feed-from-href.jpg",
        );
        expect(hrefImageFeed.podcast.itunesId).toBeUndefined();

        expect(plainImageFeed.podcast.imageUrl).toBe(
            "https://img.example.com/feed-from-string.jpg",
        );
        expect(plainImageFeed.podcast.explicit).toBe(false);
        expect(plainImageFeed.episodes[0].imageUrl).toBe(
            "https://img.example.com/feed-from-string.jpg",
        );
        expect(plainImageFeed.podcast.itunesId).toBeUndefined();
    });

    it("continues parsing when an individual episode throws during mapping", async () => {
        const brokenItem: Record<string, unknown> = {
            title: "Broken item",
            enclosure: {
                url: "https://cdn.example.com/broken.mp3",
                type: "audio/mpeg",
            },
        };
        Object.defineProperty(brokenItem, "itunesImage", {
            get() {
                throw new Error("bad image metadata");
            },
        });

        mockFeedResponse({
            title: "Partial Failures Podcast",
            image: "https://img.example.com/podcast-fallback.jpg",
            items: [
                {
                    title: "Good item",
                    enclosure: {
                        url: "https://cdn.example.com/good.mp3",
                        type: "audio/mpeg",
                    },
                },
                brokenItem,
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/partial-failures.xml",
        );

        expect(result.episodes).toHaveLength(1);
        expect(result.episodes[0].title).toBe("Good item");
        expect(mockLogger.error).toHaveBeenCalledWith(
            "Failed to parse episode",
            { episodeIndex: 1, error: expect.any(Error) },
        );
    });

    it("captures cache validators and forwards conditional headers", async () => {
        mockFeedResponse(
            {
                title: "Conditional Feed",
                items: [
                    {
                        title: "Conditional Episode",
                        enclosure: {
                            url: "https://cdn.example.com/conditional.mp3",
                            type: "audio/mpeg",
                        },
                    },
                ],
            },
            {
                etag: "etag-conditional",
                "last-modified": "Mon, 02 Mar 2026 00:00:00 GMT",
            },
        );

        const result = await rssParserService.parseFeed(
            "https://example.com/conditional.xml",
            {
                headers: {
                    "If-None-Match": "etag-old",
                    "If-Modified-Since": "Sun, 01 Mar 2026 00:00:00 GMT",
                },
            },
        );

        expect(mockAxiosGet).toHaveBeenCalledWith(
            "https://example.com/conditional.xml",
            expect.objectContaining({
                headers: expect.objectContaining({
                    "If-None-Match": "etag-old",
                    "If-Modified-Since": "Sun, 01 Mar 2026 00:00:00 GMT",
                }),
            }),
        );
        expect(result.feedMetadata).toEqual({
            etag: "etag-conditional",
            lastModified: "Mon, 02 Mar 2026 00:00:00 GMT",
        });
    });

    it("throws a not-modified error for conditional 304 responses", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 304,
            headers: {
                etag: "etag-304",
                "last-modified": "Tue, 03 Mar 2026 00:00:00 GMT",
            },
            data: "",
        });

        await expect(
            rssParserService.parseFeed("https://example.com/not-modified.xml", {
                headers: {
                    "If-None-Match": "etag-304",
                },
            }),
        ).rejects.toEqual(
            expect.objectContaining({
                name: "RSSFeedNotModifiedError",
                etag: "etag-304",
                lastModified: "Tue, 03 Mar 2026 00:00:00 GMT",
            }),
        );
        expect(mockParseString).not.toHaveBeenCalled();
    });

    it("keeps feed and redirect URLs, authors, episode titles and parse errors out of diagnostics", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 302,
            headers: {
                location: "https://media.invalid/feed?key=private-redirect",
            },
            data: "",
        });
        const malformed = {
            title: "private-broken",
            get enclosure(): never {
                throw new Error("private-error");
            },
        };
        mockFeedResponse({
            title: "private-title",
            author: "private-author",
            items: [
                { title: "private-missing" },
                {
                    title: "private-oversize",
                    enclosure: {
                        url: "https://media.invalid/private-audio",
                        type: "audio/mpeg",
                        length: "-1",
                    },
                },
                malformed,
                {
                    title: "private-ok",
                    enclosure: {
                        url: "https://media.invalid/private-audio",
                        type: "audio/mpeg",
                    },
                },
            ],
        });
        const result = await rssParserService.parseFeed(
            "https://example.com/private-source",
        );
        expect(result.podcast.title).toBe("private-title");
        expect(result.episodes.map((e) => e.title)).toEqual(["private-ok"]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        const output = [
            mockLogger.debug,
            mockLogger.warn,
            mockLogger.error,
        ].flatMap((fn) => fn.mock.calls);
        expect(inspect(output, { depth: null }).includes("private-")).toBe(
            false,
        );
    });

    it.each([
        new Error("private-network"),
        { code: "private-code" },
        {
            isAxiosError: true,
            response: { status: "private-status", data: "private-body" },
        },
        { isAxiosError: true, response: { status: 1000 } },
        { isAxiosError: true, response: { status: 200.5 } },
    ])(
        "contains untrusted network failures at the parser boundary",
        async (failure) => {
            mockAxiosGet.mockRejectedValueOnce(failure);
            await expect(
                rssParserService.parseFeed("https://media.invalid/test"),
            ).rejects.toThrow(
                /^Failed to parse podcast feed: Unknown feed error$/,
            );
            expect(mockLogger.error).not.toHaveBeenCalled();
        },
    );

    it.each(["ENOTFOUND", "CERT_HAS_EXPIRED", "ERR_BAD_RESPONSE"])(
        "keeps only transport code %s",
        async (code) => {
            mockAxiosGet.mockRejectedValueOnce(
                Object.assign(new Error("private-network"), { code }),
            );
            await expect(
                rssParserService.parseFeed("https://media.invalid/test"),
            ).rejects.toMatchObject({
                message:
                    "Failed to parse podcast feed: request failed: " + code,
            });
        },
    );
    it("does not label a post-parse TypeError as invalid XML", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data: "<rss />",
        });
        mockParseString.mockResolvedValueOnce({
            get title() {
                throw new TypeError("private");
            },
        });
        await expect(
            rssParserService.parseFeed("https://media.invalid/test"),
        ).rejects.toThrow(/^Failed to parse podcast feed: Unknown feed error$/);
    });
    it("does not relay XML exception details to the caller", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data: "<rss />",
        });
        mockParseString.mockRejectedValueOnce(new Error("private-xml"));
        await expect(
            rssParserService.parseFeed("https://media.invalid/test"),
        ).rejects.toThrow(/^Failed to parse podcast feed: invalid feed XML$/);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("releases the error response stream and preserves only its numeric status", async () => {
        const body = Readable.from(["private-body"]);
        mockAxiosGet.mockRejectedValueOnce({
            isAxiosError: true,
            response: { status: 404, data: body },
        });
        await expect(
            rssParserService.parseFeed("https://media.invalid/test"),
        ).rejects.toThrow(/^Failed to parse podcast feed: Status code 404$/);
        expect(body.destroyed).toBe(true);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("releases an unchanged feed stream without reporting an error", async () => {
        const body = Readable.from([]);
        mockAxiosGet.mockResolvedValueOnce({
            status: 304,
            headers: { etag: "validator" },
            data: body,
        });
        await expect(
            rssParserService.parseFeed("https://media.invalid/test"),
        ).rejects.toBeInstanceOf(RSSFeedNotModifiedError);
        expect(body.destroyed).toBe(true);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("classifies a request timeout without returning the dependency message", async () => {
        mockAxiosGet.mockRejectedValueOnce(
            Object.assign(new Error("private-timeout"), {
                isAxiosError: true,
                code: "ECONNABORTED",
            }),
        );

        await expect(
            rssParserService.parseFeed("https://example.com/unreachable.xml"),
        ).rejects.toThrow("Failed to parse podcast feed: request timed out");

        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("uses a curated message when a dependency rejects with a non-Error value", async () => {
        mockAxiosGet.mockRejectedValueOnce("raw upstream failure");

        await expect(
            rssParserService.parseFeed("https://example.com/unreachable.xml"),
        ).rejects.toThrow("Failed to parse podcast feed: Unknown feed error");

        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it("rejects unsafe feed urls before parseURL is called", async () => {
        await expect(
            rssParserService.parseFeed("http://127.0.0.1/private-feed.xml"),
        ).rejects.toThrow(
            "Failed to parse podcast feed: Invalid or private feed URL",
        );

        expect(mockAxiosGet).not.toHaveBeenCalled();
    });

    it("follows a safe redirect hop and parses the destination feed", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 301,
            headers: { location: "https://example.com/moved.xml" },
            data: "",
        });
        mockFeedResponse({
            title: "Moved Feed",
            items: [
                {
                    title: "Episode",
                    enclosure: {
                        url: "https://cdn.example.com/moved.mp3",
                        type: "audio/mpeg",
                    },
                },
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/feed.xml",
        );

        expect(result.podcast.title).toBe("Moved Feed");
        expect(mockAxiosGet).toHaveBeenCalledTimes(2);
        expect(mockAxiosGet).toHaveBeenLastCalledWith(
            "https://example.com/moved.xml",
            // Redirects must be followed manually (per-hop SSRF check), never
            // delegated to axios.
            expect.objectContaining({ maxRedirects: 0 }),
        );
    });

    it("blocks a redirect hop that targets a private address", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 302,
            headers: { location: "http://10.0.0.5/internal-feed.xml" },
            data: "",
        });

        await expect(
            rssParserService.parseFeed("https://example.com/feed.xml"),
        ).rejects.toThrow(
            "Failed to parse podcast feed: Invalid or private feed redirect target",
        );
        // The private hop is never fetched.
        expect(mockAxiosGet).toHaveBeenCalledTimes(1);
        expect(mockParseString).not.toHaveBeenCalled();
    });

    it("gives up after too many redirect hops", async () => {
        for (let hop = 0; hop < 6; hop += 1) {
            mockAxiosGet.mockResolvedValueOnce({
                status: 301,
                headers: { location: `https://example.com/hop-${hop}.xml` },
                data: "",
            });
        }

        await expect(
            rssParserService.parseFeed("https://example.com/feed.xml"),
        ).rejects.toThrow("Failed to parse podcast feed: Too many redirects");
        expect(mockParseString).not.toHaveBeenCalled();
    });

    it("rejects a redirect without a Location header", async () => {
        mockAxiosGet.mockResolvedValueOnce({
            status: 302,
            headers: {},
            data: "",
        });

        await expect(
            rssParserService.parseFeed("https://example.com/feed.xml"),
        ).rejects.toThrow(
            "Failed to parse podcast feed: Redirect without a Location header",
        );
    });

    it("rejects a feed whose declared length exceeds the byte limit before parsing", async () => {
        const body = Readable.from([Buffer.from("tiny")]);
        const destroySpy = jest.spyOn(body, "destroy");
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            headers: { "content-length": String(5 * 1024 * 1024 + 1) },
            data: body,
        });

        await expect(
            rssParserService.parseFeed("https://example.com/oversized.xml"),
        ).rejects.toThrow("Podcast feed exceeds maximum size");

        expect(destroySpy).toHaveBeenCalled();
        expect(mockParseString).not.toHaveBeenCalled();
    });

    it("destroys a feed stream when observed bytes exceed the byte limit", async () => {
        const body = Readable.from([
            Buffer.alloc(3 * 1024 * 1024),
            Buffer.alloc(3 * 1024 * 1024),
        ]);
        const destroySpy = jest.spyOn(body, "destroy");
        mockAxiosGet.mockResolvedValueOnce({
            status: 200,
            headers: {},
            data: body,
        });

        await expect(
            rssParserService.parseFeed("https://example.com/stream-bomb.xml"),
        ).rejects.toThrow("Podcast feed exceeds maximum size");

        expect(destroySpy).toHaveBeenCalled();
        expect(mockParseString).not.toHaveBeenCalled();
    });

    it("rejects feeds whose parsed item count exceeds the episode limit", async () => {
        mockFeedResponse({
            title: "Unbounded Feed",
            items: Array.from({ length: 1001 }, (_, index) => ({
                title: `Episode ${index}`,
                enclosure: {
                    url: `https://cdn.example.com/${index}.mp3`,
                    type: "audio/mpeg",
                },
            })),
        });

        await expect(
            rssParserService.parseFeed("https://example.com/unbounded.xml"),
        ).rejects.toThrow("Podcast feed exceeds maximum episode count");
    });

    it("closes the connection when the caller cancels a feed that stops half way", async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200);
            res.write("<rss>");
        }).listen(0, "127.0.0.1");
        try {
            await once(server, "listening");
            const { port } = server.address() as AddressInfo;
            // Only the address is replaced. Loopback feeds are refused.
            mockAxiosGet.mockImplementationOnce((_url, options) =>
                jest
                    .requireActual("axios")
                    .default.get(`http://127.0.0.1:${port}`, options),
            );
            const cancel = new AbortController();
            const closed = once(server, "request").then(([, res]) => {
                setTimeout(() => cancel.abort(), 50);
                return once(res, "close");
            });
            await expect(
                rssParserService.parseFeed("https://example.com/stuck.xml", {
                    signal: cancel.signal,
                }),
            ).rejects.toThrow("request failed: ERR_CANCELED");
            await closed;
            expect(mockParseString).not.toHaveBeenCalled();
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    it("excludes episodes whose declared enclosure size exceeds the media limit", async () => {
        mockFeedResponse({
            title: "Oversized Enclosure Feed",
            items: [
                {
                    title: "Oversized Episode",
                    enclosure: {
                        url: "https://cdn.example.com/oversized.mp3",
                        type: "audio/mpeg",
                        length: String(1024 * 1024 * 1024 + 1),
                    },
                },
                {
                    title: "Bounded Episode",
                    enclosure: {
                        url: "https://cdn.example.com/bounded.mp3",
                        type: "audio/mpeg",
                        length: "1024",
                    },
                },
            ],
        });

        const result = await rssParserService.parseFeed(
            "https://example.com/enclosure-bounds.xml",
        );

        expect(result.episodes.map((episode) => episode.title)).toEqual([
            "Bounded Episode",
        ]);
    });
});
