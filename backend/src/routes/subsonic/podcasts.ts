import { type Request, type Response } from "express";
import { prisma } from "../../utils/db";
import { logger as rootLogger } from "../../utils/logger";
import {
    sendSubsonicError,
    sendSubsonicSuccess,
    SubsonicErrorCode,
} from "../../utils/subsonicResponse";
import { parseSubsonicId } from "../../utils/subsonicIds";
import { podcastError } from "../../services/podcastErrors";
import {
    channelSelect,
    episodeSelect,
    episodeShowSelect,
    formatPodcastChannel,
    formatPodcastEpisode,
    subscribedBy,
} from "./podcastPayloads";
import { getRequestContext, parseCountParam } from "./shared";

const logger = rootLogger.child("SubsonicPodcasts");
const MAX_EPISODES_PER_LISTED_SHOW = 500;
const NEWEST_FIRST = [
    { publishedAt: "desc" as const },
    { id: "desc" as const },
];

type ShowFilter = { kind: "all" | "invalid" } | { kind: "one"; id: string };

function parseShowFilter(value: unknown): ShowFilter {
    if (value === undefined) return { kind: "all" };
    if (typeof value !== "string") return { kind: "invalid" };
    try {
        return { kind: "one", id: parseSubsonicId(value, "podcast").id };
    } catch {
        return { kind: "invalid" };
    }
}

function wantsEpisodes(value: unknown): boolean {
    return !(
        typeof value === "string" &&
        ["false", "0"].includes(value.toLowerCase())
    );
}

async function loadChannels(
    userId: string,
    showId: string | undefined,
): Promise<Record<string, unknown>[]> {
    const shows = await prisma.podcast.findMany({
        where: { ...subscribedBy(userId), id: showId },
        select: channelSelect,
        orderBy: [{ title: "asc" }, { id: "asc" }],
    });
    return shows.map((show) => formatPodcastChannel(show));
}

async function loadChannelsWithEpisodes(
    userId: string,
    showId: string | undefined,
): Promise<Record<string, unknown>[]> {
    const shows = await prisma.podcast.findMany({
        where: { ...subscribedBy(userId), id: showId },
        select: {
            ...channelSelect,
            episodes: {
                select: episodeSelect(userId),
                orderBy: NEWEST_FIRST,
                take: showId ? undefined : MAX_EPISODES_PER_LISTED_SHOW,
            },
        },
        orderBy: [{ title: "asc" }, { id: "asc" }],
    });
    return shows.map(({ episodes, ...show }) =>
        formatPodcastChannel(show, episodes),
    );
}

/** List the listener's subscribed shows, or one of them with every episode. */
export async function handleGetPodcasts(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const filter = parseShowFilter(req.query.id);
    const showId = filter.kind === "one" ? filter.id : undefined;
    const load = wantsEpisodes(req.query.includeEpisodes)
        ? loadChannelsWithEpisodes
        : loadChannels;
    try {
        const channel =
            filter.kind === "invalid" ? [] : await load(req.user!.id, showId);
        if (filter.kind !== "all" && channel.length === 0) {
            sendSubsonicError(
                res,
                SubsonicErrorCode.NOT_FOUND,
                "Podcast not found",
                format,
                callback,
            );
            return;
        }
        sendSubsonicSuccess(res, { podcasts: { channel } }, format, callback);
    } catch (error) {
        logger.error("Podcast listing failed", { error: podcastError(error) });
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to fetch podcasts",
            format,
            callback,
        );
    }
}

/** List the newest episodes across the listener's subscriptions. */
export async function handleGetNewestPodcasts(
    req: Request,
    res: Response,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    const userId = req.user!.id;
    try {
        const episodes = await prisma.podcastEpisode.findMany({
            where: { podcast: subscribedBy(userId) },
            select: {
                ...episodeSelect(userId),
                podcast: { select: episodeShowSelect },
            },
            orderBy: NEWEST_FIRST,
            take: Math.max(1, parseCountParam(req.query.count, 20, 500)),
        });
        const episode = episodes.map(({ podcast, ...row }) =>
            formatPodcastEpisode(row, podcast),
        );
        sendSubsonicSuccess(
            res,
            { newestPodcasts: { episode } },
            format,
            callback,
        );
    } catch (error) {
        logger.error("Newest podcast listing failed", {
            error: podcastError(error),
        });
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Failed to fetch newest podcasts",
            format,
            callback,
        );
    }
}
