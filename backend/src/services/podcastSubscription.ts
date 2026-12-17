import { PodcastMediaError } from "./podcastErrors";
import { z } from "zod";
import { prisma } from "../utils/db";
import { hasErrorCode } from "../utils/prismaErrors";
import {
    episodeFields,
    feedFields,
    type ParsedFeed,
} from "./podcastFeedFields";
import { rssParserService } from "./rssParser";

const summary = z.object({ id: z.string().min(1), title: z.string().min(1) });
type Podcast = z.infer<typeof summary>;
const select = { id: true, title: true } as const;
type Subscription = {
    userId: string;
    feedUrl: string;
    itunesId?: string;
};

async function findPodcast(feedUrl: string) {
    const podcast = await prisma.podcast.findUnique({
        where: { feedUrl },
        select,
    });
    return podcast === null ? null : summary.parse(podcast);
}

async function joinPodcast(
    userId: string,
    podcast: Podcast,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    // The composite listener and podcast key is the only unique constraint.
    const { count } = await prisma.podcastSubscription.createMany({
        data: [{ userId, podcastId: podcast.id }],
        skipDuplicates: true,
    });
    if (count !== 0 && count !== 1)
        throw new PodcastMediaError("Invalid subscription count");
    return {
        podcast,
        message: count === 0 ? "Already subscribed" : "Subscribed successfully",
    };
}

function newPodcast(
    { userId, feedUrl, itunesId }: Subscription,
    parsed: ParsedFeed,
) {
    const episodes = parsed.episodes.map(episodeFields);
    return {
        feedUrl,
        ...feedFields(parsed),
        itunesId: itunesId || parsed.podcast.itunesId,
        episodes: episodes.length
            ? { createMany: { data: episodes, skipDuplicates: true } }
            : undefined,
        subscriptions: { create: { userId } },
    };
}

/** Subscribe one listener to a validated feed URL. Fetch the RSS feed outside the transaction. */
export async function subscribeToPodcast(
    input: Subscription,
    signal: AbortSignal,
) {
    const { feedUrl, userId } = input;
    if (!userId || !feedUrl)
        throw new PodcastMediaError("Missing podcast subscription details");
    signal.throwIfAborted();
    const existing = await findPodcast(feedUrl);
    if (existing) return joinPodcast(userId, existing, signal);
    signal.throwIfAborted();
    const parsed = await rssParserService.parseFeed(feedUrl);
    signal.throwIfAborted();
    const data = newPodcast(input, parsed);
    try {
        const row = await prisma.podcast.create({ data, select });
        return {
            podcast: summary.parse(row),
            message: "Subscribed successfully",
        };
    } catch (error) {
        // A concurrent first subscriber can win while RSS is in flight.
        // An iTunes ID collision alone never authorizes joining another URL.
        if (!hasErrorCode(error, "P2002")) throw error;
        signal.throwIfAborted();
        const winner = await findPodcast(feedUrl);
        if (!winner) throw error;
        return joinPodcast(userId, winner, signal);
    }
}
