import { PodcastMediaError } from "./podcastErrors";
import { z } from "zod";
import { prisma } from "../utils/db";
import { withPrismaRetry } from "../utils/prismaRetry";
import { getRuntimeDrainSignal } from "../utils/runtimeLifecycle";
import {
    episodeFields,
    feedFields,
    type ParsedFeed,
} from "./podcastFeedFields";
import { rssParserService, RSSFeedNotModifiedError } from "./rssParser";

const storedFeed = z.object({
    id: z.string().min(1),
    feedUrl: z.string().min(1),
    feedEtag: z.string().nullable(),
    feedLastModified: z.string().nullable(),
    lastRefreshed: z.date(),
    episodeCount: z.int().nonnegative(),
});
type StoredFeed = z.infer<typeof storedFeed>;
type Validators = ParsedFeed["feedMetadata"];

/** A missing local podcast is distinct from an error at the feed provider. */
export class MissingPodcastError extends Error {
    constructor() {
        super("Podcast not found");
        this.name = "MissingPodcastError";
    }
}

async function loadFeed(id: string, signal: AbortSignal): Promise<StoredFeed> {
    if (!id) throw new MissingPodcastError();
    const row = await withPrismaRetry(
        "refreshPodcastFeed.podcast.findUnique",
        () =>
            prisma.podcast.findUnique({
                where: { id },
                select: {
                    id: true,
                    feedUrl: true,
                    feedEtag: true,
                    feedLastModified: true,
                    lastRefreshed: true,
                    episodeCount: true,
                },
            }),
        { signal, unknownRequest: "engine-only" },
    );
    if (!row) throw new MissingPodcastError();
    const parsed = storedFeed.safeParse(row);
    if (!parsed.success || parsed.data.id !== id)
        throw new PodcastMediaError("Invalid stored podcast");
    return parsed.data;
}

function requestOptions(feed: StoredFeed) {
    const headers: Record<string, string> = {};
    if (feed.feedEtag) headers["if-none-match"] = feed.feedEtag;
    if (feed.feedLastModified)
        headers["if-modified-since"] = feed.feedLastModified;
    return Object.keys(headers).length ? { headers } : {};
}

// Only the response to the current URL and validators may advance the refresh stamp.
function observedFeed(feed: StoredFeed) {
    const { id, feedUrl, feedEtag, feedLastModified, lastRefreshed } = feed;
    return { id, feedUrl, feedEtag, feedLastModified, lastRefreshed };
}

function nextRefreshTime(feed: StoredFeed, now: number): Date {
    // A second response can have the same validators and arrive in the same clock tick.
    return new Date(Math.max(now, feed.lastRefreshed.getTime() + 1));
}

async function confirmUnchanged(
    feed: StoredFeed,
    stamp: Date,
    metadata?: Validators,
) {
    const validators = metadata
        ? {
              feedEtag: metadata.etag ?? feed.feedEtag,
              feedLastModified: metadata.lastModified ?? feed.feedLastModified,
          }
        : {};
    await prisma.podcast.update({
        where: observedFeed(feed),
        data: { lastRefreshed: stamp, ...validators },
        select: { id: true },
    });
    return { newEpisodesCount: 0, totalEpisodes: feed.episodeCount };
}

async function saveFeed(feed: StoredFeed, parsed: ParsedFeed, stamp: Date) {
    const totalEpisodes = parsed.episodes.length;
    const update = prisma.podcast.update({
        where: observedFeed(feed),
        data: { ...feedFields(parsed), lastRefreshed: stamp },
        select: { id: true },
    });
    if (totalEpisodes === 0) {
        await update;
        return { newEpisodesCount: 0, totalEpisodes };
    }
    // Prisma defers both writes. A failed insert must also roll back the validators.
    const insert = prisma.podcastEpisode.createMany({
        data: parsed.episodes.map((ep) => ({
            podcastId: feed.id,
            ...episodeFields(ep),
        })),
        skipDuplicates: true,
    });
    const [, created] = await prisma.$transaction([update, insert]);
    return { newEpisodesCount: created.count, totalEpisodes };
}

async function refreshObservedFeed(
    feed: StoredFeed,
    signal: AbortSignal,
    cancellable: boolean,
) {
    let parsed: ParsedFeed;
    try {
        parsed = await rssParserService.parseFeed(feed.feedUrl, {
            ...requestOptions(feed),
            ...(cancellable && { signal }),
        });
    } catch (error) {
        if (!(error instanceof RSSFeedNotModifiedError)) throw error;
        signal.throwIfAborted();
        return confirmUnchanged(feed, nextRefreshTime(feed, Date.now()), error);
    }
    signal.throwIfAborted();
    const stamp = nextRefreshTime(feed, Date.now());
    if ("notModified" in parsed && parsed.notModified === true) {
        return confirmUnchanged(feed, stamp);
    }
    return saveFeed(feed, parsed, stamp);
}

/**
 * Refresh a stored podcast. Read the winner of a concurrent refresh without
 * replaying writes. With a cancel signal, an abort or a shutdown also ends the
 * feed request.
 */
export async function refreshPodcastFeed(
    podcastId: string,
    cancel?: AbortSignal,
): Promise<{ newEpisodesCount: number; totalEpisodes: number }> {
    const drain = getRuntimeDrainSignal();
    const signal = cancel ? AbortSignal.any([drain, cancel]) : drain;
    const feed = await loadFeed(podcastId, signal);
    signal.throwIfAborted();
    try {
        return await refreshObservedFeed(feed, signal, cancel !== undefined);
    } catch (error) {
        if (
            !error ||
            typeof error !== "object" ||
            !("code" in error) ||
            error.code !== "P2025"
        )
            throw error;
        const current = await loadFeed(podcastId, signal);
        if (
            current.feedUrl !== feed.feedUrl ||
            current.lastRefreshed <= feed.lastRefreshed
        )
            throw error;
        return { newEpisodesCount: 0, totalEpisodes: current.episodeCount };
    }
}
