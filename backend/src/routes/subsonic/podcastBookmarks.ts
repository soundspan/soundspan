import type { Request, Response } from "express";
import { podcastError } from "../../services/podcastErrors";
import {
    deleteEpisodeBookmark,
    listenerEpisode,
    recordEpisodeListen,
    saveEpisodeBookmark,
} from "../../services/podcastListenerState";
import { prisma } from "../../utils/db";
import { logger as rootLogger } from "../../utils/logger";
import { isPodcastEpisodeId, parseSubsonicId } from "../../utils/subsonicIds";
import {
    sendSubsonicError,
    sendSubsonicSuccess,
    SubsonicErrorCode,
} from "../../utils/subsonicResponse";
import {
    episodeSelect,
    episodeShowSelect,
    formatEpisodeChild,
    positionMilliseconds,
    subscribedBy,
} from "./podcastPayloads";
import type { SubsonicScrobbleRequest } from "./scrobbleMapping";
import { getRequestContext, getRequiredQueryString } from "./shared";

const logger = rootLogger.child("SubsonicPodcastBookmarks");
const MAX_POSITION_MS = 2_147_483_647;

type EpisodeScrobbles = SubsonicScrobbleRequest["episodes"];

/** A formatted bookmark with the time that orders it. */
interface DatedBookmark {
    changedAt: Date;
    bookmark: Record<string, unknown>;
}

function parseEpisodePosition(raw: string): number | null {
    if (!/^\d+$/.test(raw)) return null;
    const milliseconds = Number(raw);
    return milliseconds <= MAX_POSITION_MS ? milliseconds / 1000 : null;
}

function episodeAccess(userId: string, rawId: string) {
    try {
        const { id } = parseSubsonicId(rawId, "podcastEpisode");
        return listenerEpisode(userId, id);
    } catch {
        return null;
    }
}

type EpisodeAccess = NonNullable<ReturnType<typeof episodeAccess>>;

async function answerEpisodeChange(
    req: Request,
    res: Response,
    failure: string,
    change: (access: EpisodeAccess) => Promise<boolean>,
): Promise<void> {
    const { format, callback } = getRequestContext(req);
    try {
        const access = episodeAccess(req.user!.id, String(req.query.id));
        if (access && (await change(access))) {
            sendSubsonicSuccess(res, {}, format, callback);
            return;
        }
        sendSubsonicError(
            res,
            SubsonicErrorCode.NOT_FOUND,
            "Episode not found",
            format,
            callback,
        );
    } catch (error) {
        logger.error(failure, { error: podcastError(error) });
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            failure,
            format,
            callback,
        );
    }
}

function namesEpisode(req: Request): boolean {
    const { id } = req.query;
    return typeof id === "string" && isPodcastEpisodeId(id);
}

/** Save an episode position when the request names one. Return false for any other ID. */
export async function createEpisodeBookmark(
    req: Request,
    res: Response,
): Promise<boolean> {
    if (!namesEpisode(req)) return false;
    const { format, callback } = getRequestContext(req);
    const raw = getRequiredQueryString(req, res, "position", format, callback);
    if (!raw) return true;
    const position = parseEpisodePosition(raw);
    if (position === null) {
        sendSubsonicError(
            res,
            SubsonicErrorCode.GENERIC,
            "Invalid bookmark position",
            format,
            callback,
        );
        return true;
    }
    await answerEpisodeChange(req, res, "Failed to save bookmark", (access) =>
        saveEpisodeBookmark(access, position),
    );
    return true;
}

/** Finish or clear an episode when the request names one. Return false for any other ID. */
export async function removeEpisodeBookmark(
    req: Request,
    res: Response,
): Promise<boolean> {
    if (!namesEpisode(req)) return false;
    await answerEpisodeChange(
        req,
        res,
        "Failed to delete bookmark",
        deleteEpisodeBookmark,
    );
    return true;
}

/** Load the listener's unfinished episodes as bookmarks. */
export async function loadEpisodeBookmarks(
    userId: string,
    username: string,
): Promise<DatedBookmark[]> {
    const rows = await prisma.podcastProgress.findMany({
        where: {
            userId,
            isFinished: false,
            currentTime: { gt: 0 },
            episode: { podcast: subscribedBy(userId) },
        },
        select: {
            currentTime: true,
            createdAt: true,
            lastPlayedAt: true,
            episode: {
                select: {
                    ...episodeSelect(userId),
                    podcast: { select: episodeShowSelect },
                },
            },
        },
        orderBy: [{ lastPlayedAt: "desc" }, { episodeId: "asc" }],
    });
    return rows.flatMap((row) => {
        const position = positionMilliseconds(row.currentTime);
        if (position === 0) return [];
        const { podcast, ...episode } = row.episode;
        return {
            changedAt: row.lastPlayedAt,
            bookmark: {
                position,
                username,
                comment: "",
                created: row.createdAt.toISOString(),
                changed: row.lastPlayedAt.toISOString(),
                entry: formatEpisodeChild(episode, podcast),
            },
        };
    });
}

/** Order song and episode bookmarks by their last change. Ties keep their given order. */
export function newestFirst(
    bookmarks: DatedBookmark[],
): Record<string, unknown>[] {
    return [...bookmarks]
        .sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime())
        .map(({ bookmark }) => bookmark);
}

/** Check that the listener subscribes to every episode of a scrobble request. */
export async function ensureListenerEpisodesExist(
    userId: string,
    episodes: EpisodeScrobbles,
): Promise<boolean> {
    const ids = [...new Set(episodes.map(({ episodeId }) => episodeId))];
    if (ids.length === 0) return true;
    const rows = await prisma.podcastEpisode.findMany({
        where: { id: { in: ids }, podcast: subscribedBy(userId) },
        select: { id: true },
    });
    return rows.length === ids.length;
}

/** Apply submitted listens to episode progress. Now-playing reports change nothing. */
export async function recordEpisodeListens(
    userId: string,
    episodes: EpisodeScrobbles,
): Promise<void> {
    const submitted = episodes.filter(({ kind }) => kind === "scrobble");
    if (submitted.length === 0) return;
    // Only unfinished progress can change, so other episodes need no transaction.
    const unfinished = await prisma.podcastProgress.findMany({
        where: {
            userId,
            episodeId: {
                in: [...new Set(submitted.map(({ episodeId }) => episodeId))],
            },
            isFinished: false,
        },
        select: { episodeId: true },
    });
    for (const { episodeId } of unfinished)
        await recordEpisodeListen(listenerEpisode(userId, episodeId));
}
