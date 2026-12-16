import Parser from "rss-parser";
import axios, { type AxiosResponse } from "axios";
import { logger } from "../utils/logger";
import {
    resolveSafeOutboundUrl,
    resolveSafeOutboundRedirectTarget,
} from "./outboundUrlSafety";
import {
    classifyPodcastEnclosureMimeType,
    type PodcastEnclosureKind,
} from "./podcastEnclosurePolicy";

/** Redirect-hop cap for feed fetches (matches the image proxy's limit). */
const MAX_FEED_REDIRECTS = 5;
/** Maximum RSS payload accepted before XML parsing. */
export const MAX_PODCAST_FEED_BYTES = 5 * 1024 * 1024;
/** Maximum number of feed items accepted from one RSS document. */
export const MAX_PODCAST_FEED_EPISODES = 1000;
/** Maximum declared podcast enclosure size accepted during ingestion. */
export const MAX_PODCAST_ENCLOSURE_BYTES = 1024 * 1024 * 1024;
const rssParserLogger = logger.child("RSSParser");

interface DestroyableFeedStream {
    on: (event: string, listener: (...args: any[]) => void) => unknown;
    destroy: () => unknown;
}

function isDestroyableFeedStream(
    value: unknown,
): value is DestroyableFeedStream {
    return (
        typeof value === "object" &&
        value !== null &&
        "on" in value &&
        typeof value.on === "function" &&
        "destroy" in value &&
        typeof value.destroy === "function"
    );
}

function destroyFeedBody(body: unknown): void {
    if (isDestroyableFeedStream(body)) {
        body.destroy();
    }
}

// Only application-owned messages may cross the feed boundary.
type FeedFailure =
    | "Too many redirects"
    | "Redirect without a Location header"
    | "Invalid or private feed redirect target"
    | "Invalid or private feed URL"
    | "Podcast feed exceeds maximum size"
    | "Podcast feed exceeds maximum episode count"
    | "Feed response body is not readable"
    | "Feed response was aborted"
    | "request timed out"
    | "Unknown feed error"
    | `Status code ${number}`;

class RSSFeedError extends Error {
    constructor(reason: FeedFailure) {
        super(`Failed to parse podcast feed: ${reason}`);
        this.name = "RSSFeedError";
    }
}

function feedFailure(error: unknown): RSSFeedError {
    if (axios.isAxiosError(error)) {
        destroyFeedBody(error.response?.data);
        const status = error.response?.status;
        if (
            typeof status === "number" &&
            Number.isInteger(status) &&
            status >= 100 &&
            status <= 599
        ) {
            return new RSSFeedError(`Status code ${status}`);
        }
        if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
            return new RSSFeedError("request timed out");
        }
    }
    return new RSSFeedError("Unknown feed error");
}

interface RSSPodcast {
    title: string;
    author?: string;
    description?: string;
    imageUrl?: string;
    language?: string;
    explicit?: boolean;
    itunesId?: string;
}

interface RSSEpisode {
    guid: string;
    title: string;
    description?: string;
    audioUrl: string;
    duration: number; // seconds
    publishedAt: Date;
    episodeNumber?: number;
    season?: number;
    imageUrl?: string;
    fileSize?: number; // bytes
    mimeType?: string;
}

interface PlayableEnclosure {
    url: string;
    type?: string;
    length?: string;
    kind: Exclude<PodcastEnclosureKind, "unsupported">;
    mimeType: string;
}

interface ParsedEpisode {
    episode: RSSEpisode;
    enclosureKind: PlayableEnclosure["kind"];
}

interface ParsedEpisodes {
    episodes: RSSEpisode[];
    videoEpisodeCount: number;
}

interface ParsedPodcastFeed {
    podcast: RSSPodcast;
    episodes: RSSEpisode[];
    feedMetadata: {
        etag?: string;
        lastModified?: string;
    };
}

interface RSSFeedRequestOptions {
    headers?: Record<string, string>;
}

type FeedMetadata = ParsedPodcastFeed["feedMetadata"];

/** Conditional response carrying the next validators for a stored podcast. */
export class RSSFeedNotModifiedError extends Error {
    readonly etag?: string;
    readonly lastModified?: string;

    constructor(etag?: string, lastModified?: string) {
        super("Feed not modified");
        this.name = "RSSFeedNotModifiedError";
        this.etag = etag;
        this.lastModified = lastModified;
    }
}

class RSSParserService {
    private createParser(): Parser {
        return new Parser({
            customFields: {
                feed: [
                    ["itunes:author", "itunesAuthor"] as any,
                    ["itunes:image", "itunesImage"] as any,
                    ["itunes:explicit", "itunesExplicit"] as any,
                    ["itunes:type", "itunesType"] as any,
                ],
                item: [
                    ["itunes:author", "itunesAuthor"] as any,
                    ["itunes:duration", "itunesDuration"] as any,
                    ["itunes:image", "itunesImage"] as any,
                    ["itunes:episode", "itunesEpisode"] as any,
                    ["itunes:season", "itunesSeason"] as any,
                    ["itunes:explicit", "itunesExplicit"] as any,
                ],
            },
        });
    }

    private getHeaderValue(
        headers: Record<string, unknown>,
        name: string,
    ): string | undefined {
        const value = headers[name];
        return typeof value === "string" && value.trim().length > 0
            ? value.trim()
            : undefined;
    }

    private async fetchFeedResponse(
        safeFeedUrl: string,
        options: RSSFeedRequestOptions,
    ): Promise<AxiosResponse<unknown>> {
        let currentUrl = safeFeedUrl;
        for (let hop = 0; hop <= MAX_FEED_REDIRECTS; hop += 1) {
            const response = await axios.get<unknown>(currentUrl, {
                responseType: "stream",
                timeout: 60000,
                maxRedirects: 0,
                headers: {
                    Accept: "application/rss+xml",
                    "User-Agent": "rss-parser",
                    ...(options.headers ?? {}),
                },
                validateStatus: (status) =>
                    (status >= 200 && status < 300) ||
                    status === 304 ||
                    (status >= 300 && status < 400),
            });
            if (response.status < 300 || response.status === 304) {
                return response;
            }

            destroyFeedBody(response.data);
            if (hop === MAX_FEED_REDIRECTS) {
                throw new RSSFeedError("Too many redirects");
            }
            const location = this.getHeaderValue(response.headers, "location");
            if (!location) {
                throw new RSSFeedError("Redirect without a Location header");
            }
            const nextUrl = await resolveSafeOutboundRedirectTarget(
                location,
                currentUrl,
            );
            if (!nextUrl) {
                throw new RSSFeedError(
                    "Invalid or private feed redirect target",
                );
            }
            rssParserLogger.debug("Following feed redirect", { hop: hop + 1 });
            currentUrl = nextUrl;
        }
        throw new RSSFeedError("Too many redirects");
    }

    private async readFeedBody(
        response: AxiosResponse<unknown>,
    ): Promise<string> {
        const declaredHeader = this.getHeaderValue(
            response.headers,
            "content-length",
        );
        const declaredLength = Number(declaredHeader ?? 0);
        if (
            !Number.isSafeInteger(declaredLength) ||
            declaredLength < 0 ||
            declaredLength > MAX_PODCAST_FEED_BYTES
        ) {
            destroyFeedBody(response.data);
            throw new RSSFeedError("Podcast feed exceeds maximum size");
        }

        if (typeof response.data === "string") {
            if (Buffer.byteLength(response.data) > MAX_PODCAST_FEED_BYTES) {
                throw new RSSFeedError("Podcast feed exceeds maximum size");
            }
            return response.data;
        }
        if (Buffer.isBuffer(response.data)) {
            if (response.data.byteLength > MAX_PODCAST_FEED_BYTES) {
                throw new RSSFeedError("Podcast feed exceeds maximum size");
            }
            return response.data.toString("utf8");
        }
        if (!isDestroyableFeedStream(response.data)) {
            throw new RSSFeedError("Feed response body is not readable");
        }

        return this.readFeedStream(response.data);
    }

    private readFeedStream(stream: DestroyableFeedStream): Promise<string> {
        return new Promise<string>((resolve, reject) => {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let settled = false;
            const settle = (error?: Error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve(Buffer.concat(chunks).toString("utf8"));
            };

            stream.on("data", (chunk: Buffer | Uint8Array | string) => {
                if (settled) return;
                const buffer = Buffer.isBuffer(chunk)
                    ? chunk
                    : Buffer.from(chunk);
                totalBytes += buffer.byteLength;
                if (totalBytes > MAX_PODCAST_FEED_BYTES) {
                    settle(
                        new RSSFeedError("Podcast feed exceeds maximum size"),
                    );
                    stream.destroy();
                    return;
                }
                chunks.push(buffer);
            });
            stream.on("end", () => settle());
            stream.on("error", (error: Error) => settle(error));
            stream.on("aborted", () =>
                settle(new RSSFeedError("Feed response was aborted")),
            );
        });
    }

    private getFeedMetadata(response: AxiosResponse<unknown>): FeedMetadata {
        return {
            etag: this.getHeaderValue(response.headers, "etag"),
            lastModified: this.getHeaderValue(
                response.headers,
                "last-modified",
            ),
        };
    }

    private parsePodcast(feed: any): RSSPodcast {
        return {
            title: feed.title || "Unknown Podcast",
            author: feed.itunesAuthor || feed.author || undefined,
            description: feed.description || undefined,
            imageUrl: this.extractImageUrl(feed),
            language: feed.language || undefined,
            explicit: this.parseExplicit(feed.itunesExplicit),
            itunesId: this.extractItunesId(feed),
        };
    }

    private getBoundedFeedItems(feed: any): any[] {
        const items = Array.isArray(feed.items) ? feed.items : [];
        if (items.length > MAX_PODCAST_FEED_EPISODES) {
            throw new RSSFeedError(
                "Podcast feed exceeds maximum episode count",
            );
        }
        return items;
    }

    /**
     * Parse an RSS podcast feed from a URL
     */
    async parseFeed(
        feedUrl: string,
        options: RSSFeedRequestOptions = {},
    ): Promise<ParsedPodcastFeed> {
        try {
            const safeFeedUrl = await resolveSafeOutboundUrl(feedUrl);
            if (!safeFeedUrl) {
                throw new RSSFeedError("Invalid or private feed URL");
            }
            const response = await this.fetchFeedResponse(safeFeedUrl, options);
            const feedMetadata = this.getFeedMetadata(response);

            if (response.status === 304) {
                destroyFeedBody(response.data);
                throw new RSSFeedNotModifiedError(
                    feedMetadata.etag,
                    feedMetadata.lastModified,
                );
            }

            const feedBody = await this.readFeedBody(response);
            const feed = await this.createParser().parseString(feedBody);
            const items = this.getBoundedFeedItems(feed);
            const podcast = this.parsePodcast(feed);

            const { episodes, videoEpisodeCount } = this.parseEpisodes(
                items,
                podcast,
            );
            if (videoEpisodeCount > 0) {
                rssParserLogger.debug("Parsed video podcast episodes", {
                    videoEpisodeCount,
                });
            }
            rssParserLogger.debug("Parsed feed", {
                itemCount: items.length,
                episodeCount: episodes.length,
            });

            return { podcast, episodes, feedMetadata };
        } catch (error) {
            if (
                error instanceof RSSFeedNotModifiedError ||
                error instanceof RSSFeedError
            )
                throw error;
            throw feedFailure(error);
        }
    }

    private parseEpisodes(items: any[], podcast: RSSPodcast): ParsedEpisodes {
        const episodes: RSSEpisode[] = [];
        let videoEpisodeCount = 0;
        for (const item of items) {
            const parsed = this.parseEpisodeSafely(item, podcast);
            if (!parsed) continue;
            episodes.push(parsed.episode);
            if (parsed.enclosureKind === "video") videoEpisodeCount += 1;
        }
        return { episodes, videoEpisodeCount };
    }

    private parseEpisodeSafely(
        item: any,
        podcast: RSSPodcast,
    ): ParsedEpisode | null {
        try {
            return this.parseEpisode(item, podcast);
        } catch {
            rssParserLogger.error("Failed to parse episode");
            return null;
        }
    }

    private parseEpisode(item: any, podcast: RSSPodcast): ParsedEpisode | null {
        const enclosure = this.findPlayableEnclosure(item);
        if (!enclosure) {
            rssParserLogger.warn("Skipping episode without playable media");
            return null;
        }
        const fileSize = this.parseEnclosureSize(enclosure.length);
        if (this.isRejectedEnclosureSize(enclosure.length)) {
            rssParserLogger.warn(
                "Skipping episode above the enclosure size limit",
            );
            return null;
        }

        return {
            episode: this.buildEpisode(item, podcast, enclosure, fileSize),
            enclosureKind: enclosure.kind,
        };
    }

    private buildEpisode(
        item: any,
        podcast: RSSPodcast,
        enclosure: PlayableEnclosure,
        fileSize?: number,
    ): RSSEpisode {
        return {
            guid: item.guid || item.link || item.title || "",
            title: item.title || "Unknown Episode",
            description: item.content || item.contentSnippet || undefined,
            audioUrl: enclosure.url,
            duration: this.parseDuration(item.itunesDuration),
            publishedAt: item.pubDate ? new Date(item.pubDate) : new Date(),
            episodeNumber: item.itunesEpisode
                ? parseInt(item.itunesEpisode)
                : undefined,
            season: item.itunesSeason ? parseInt(item.itunesSeason) : undefined,
            imageUrl:
                this.extractImageUrl(item) || podcast.imageUrl || undefined,
            fileSize,
            mimeType: this.resolveEnclosureMimeType(enclosure),
        };
    }

    private parseEnclosureSize(length?: string): number | undefined {
        if (!length) return undefined;
        const parsed = Number(length);
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
    }

    private isRejectedEnclosureSize(length?: string): boolean {
        if (!length) return false;
        const parsed = Number(length);
        return (
            !Number.isSafeInteger(parsed) ||
            parsed < 0 ||
            parsed > MAX_PODCAST_ENCLOSURE_BYTES
        );
    }

    /**
     * Extract image URL from feed/item
     */
    private extractImageUrl(data: any): string | undefined {
        // Try iTunes image first
        if (data.itunesImage) {
            if (typeof data.itunesImage === "string") {
                return data.itunesImage;
            }
            if (data.itunesImage.href) {
                return data.itunesImage.href;
            }
            if (data.itunesImage.$ && data.itunesImage.$.href) {
                return data.itunesImage.$.href;
            }
        }

        // Try standard image field
        if (data.image) {
            if (typeof data.image === "string") {
                return data.image;
            }
            if (data.image.url) {
                return data.image.url;
            }
        }

        return undefined;
    }

    private findPlayableEnclosure(item: any): PlayableEnclosure | null {
        const candidates = [
            ...(item.enclosure ? [item.enclosure] : []),
            ...(Array.isArray(item.enclosures) ? item.enclosures : []),
        ];
        let firstVideo: PlayableEnclosure | null = null;
        for (const candidate of candidates) {
            const enclosure = this.toPlayableEnclosure(candidate);
            if (!enclosure) continue;
            if (enclosure.kind === "audio") return enclosure;
            firstVideo ??= enclosure;
        }
        return firstVideo;
    }

    private toPlayableEnclosure(candidate: any): PlayableEnclosure | null {
        if (!candidate?.url) return null;
        const classification = classifyPodcastEnclosureMimeType(candidate.type);
        if (classification.kind === "unsupported") return null;
        return {
            url: candidate.url,
            type: candidate.type,
            length: candidate.length,
            kind: classification.kind,
            mimeType: classification.mimeType,
        };
    }

    private resolveEnclosureMimeType(enclosure: PlayableEnclosure): string {
        if (enclosure.kind === "video") return enclosure.mimeType;
        return enclosure.mimeType || "audio/mpeg";
    }

    /**
     * Parse iTunes duration format
     * Supports: "HH:MM:SS", "MM:SS", or just seconds
     */
    private parseDuration(duration?: string): number {
        if (!duration) return 0;

        // If it's already a number (seconds)
        const asNumber = parseInt(duration);
        if (!isNaN(asNumber) && asNumber.toString() === duration) {
            return asNumber;
        }

        // Parse time format (HH:MM:SS or MM:SS)
        const parts = duration.split(":").map((p) => parseInt(p));
        if (parts.length === 3) {
            // HH:MM:SS
            return parts[0] * 3600 + parts[1] * 60 + parts[2];
        } else if (parts.length === 2) {
            // MM:SS
            return parts[0] * 60 + parts[1];
        }

        return 0;
    }

    /**
     * Parse explicit flag
     */
    private parseExplicit(explicit?: string): boolean {
        if (!explicit) return false;
        const lower = explicit.toLowerCase();
        return lower === "yes" || lower === "true" || lower === "explicit";
    }

    /**
     * Extract iTunes ID from feed
     */
    private extractItunesId(feed: any): string | undefined {
        // Try to extract from feed link (e.g., https://podcasts.apple.com/us/podcast/podcast-name/id123456789)
        if (feed.link) {
            const match = feed.link.match(/\/id(\d+)/);
            if (match) {
                return match[1];
            }
        }

        // Try from feed image URL
        if (feed.image?.url) {
            const match = feed.image.url.match(/\/id(\d+)/);
            if (match) {
                return match[1];
            }
        }

        return undefined;
    }
}

/** Shared podcast parser for validated, bounded RSS downloads. */
export const rssParserService = new RSSParserService();
