import type { Request, Response } from "express";
import { readFile } from "node:fs/promises";
import { episodeFileSuffix } from "../../services/podcastEnclosurePolicy";
import { listenerEpisode } from "../../services/podcastListenerState";
import { attachmentDisposition } from "../../utils/attachmentDisposition";
import { prisma } from "../../utils/db";
import { logger as rootLogger } from "../../utils/logger";
import { safeResolvePath } from "../../utils/safeResolvePath";
import { isPodcastEpisodeId, parseSubsonicId } from "../../utils/subsonicIds";
import {
    sendSubsonicError,
    SubsonicErrorCode,
} from "../../utils/subsonicResponse";
import {
    deliverEpisode,
    parsePlayableEpisode,
    playableEpisodeSelect,
    type EpisodeFailures,
    type PlayableEpisode,
} from "../podcastEpisodeStream";
import type { CoverImage } from "./coverArtResponse";
import {
    hasOwnEpisodeArt,
    subscribedBy,
    type PodcastArt,
} from "./podcastPayloads";
import { fetchCoverArtBuffer, getRequestContext } from "./shared";

const logger = rootLogger.child("SubsonicPodcastMedia");

function episodeFailures(req: Request, res: Response): EpisodeFailures {
    const { format, callback } = getRequestContext(req);
    const answer = (code: SubsonicErrorCode, message: string) =>
        sendSubsonicError(res, code, message, format, callback);
    return {
        missing: () => answer(SubsonicErrorCode.NOT_FOUND, "Episode not found"),
        blocked: () =>
            answer(
                SubsonicErrorCode.GENERIC,
                "Upstream audio source not allowed",
            ),
        failed: () =>
            answer(SubsonicErrorCode.GENERIC, "Failed to stream episode"),
    };
}

function episodeIdOrNull(rawId: string): string | null {
    try {
        return parseSubsonicId(rawId, "podcastEpisode").id;
    } catch {
        return null;
    }
}

async function loadListenerEpisode(
    userId: string,
    episodeId: string,
    delivery: "stream" | "download",
): Promise<PlayableEpisode | null> {
    const row = await prisma.podcastEpisode.findFirst({
        where: listenerEpisode(userId, episodeId).where,
        select: { ...playableEpisodeSelect, title: true },
    });
    if (!row) return null;
    const playable = { episode: parsePlayableEpisode(row), userId };
    if (delivery === "stream") return playable;
    const suffix = episodeFileSuffix(row.mimeType);
    return {
        ...playable,
        headers: {
            "Content-Disposition": attachmentDisposition(
                row.title,
                suffix,
                "episode",
            ),
        },
    };
}

/** Deliver an episode when the request names one. Return false for any other ID. */
export async function servePodcastEpisode(
    req: Request,
    res: Response,
    delivery: "stream" | "download",
): Promise<boolean> {
    const rawId = req.query.id;
    if (typeof rawId !== "string" || !isPodcastEpisodeId(rawId)) return false;
    const failures = episodeFailures(req, res);
    const episodeId = episodeIdOrNull(rawId);
    if (!episodeId) {
        failures.missing();
        return true;
    }
    await deliverEpisode(req, res, {
        load: () => loadListenerEpisode(req.user!.id, episodeId, delivery),
        cachedOverrun: "reject",
        failures,
        logContext: { episodeId },
    });
    return true;
}

const artSelect = { imageUrl: true, localCoverPath: true } as const;

async function loadEpisodeArt(
    userId: string,
    episodeId: string,
): Promise<PodcastArt[]> {
    const episode = await prisma.podcastEpisode.findFirst({
        where: listenerEpisode(userId, episodeId).where,
        select: { ...artSelect, podcast: { select: artSelect } },
    });
    if (!episode) return [];
    return hasOwnEpisodeArt(episode, episode.podcast)
        ? [episode, episode.podcast]
        : [episode.podcast];
}

async function loadShowArt(
    userId: string,
    showId: string,
): Promise<PodcastArt[]> {
    const show = await prisma.podcast.findFirst({
        where: { ...subscribedBy(userId), id: showId },
        select: artSelect,
    });
    return show ? [show] : [];
}

async function readLocalCover(storedPath: string): Promise<CoverImage | null> {
    const { podcastCacheService } = await import("../../services/podcastCache");
    const path = safeResolvePath(
        podcastCacheService.getCoverCacheRoot(),
        storedPath,
    );
    if (!path) return null;
    try {
        return { buffer: await readFile(path), contentType: "image/jpeg" };
    } catch {
        logger.warn("Cached podcast cover unavailable");
        return null;
    }
}

/** Feeds choose this URL, so only raster images may reach a browser from this origin. */
async function fetchRemoteCover(url: string): Promise<CoverImage | null> {
    const { buffer, contentType } = await fetchCoverArtBuffer(url);
    const type = contentType.split(";", 1)[0].trim().toLowerCase();
    const raster = /^image\/(?!svg)[a-z0-9.+-]+$/.test(type);
    return raster ? { buffer, contentType: type } : null;
}

async function openArt(art: PodcastArt): Promise<CoverImage | null> {
    const local = art.localCoverPath
        ? await readLocalCover(art.localCoverPath)
        : null;
    if (local) return local;
    return art.imageUrl ? fetchRemoteCover(art.imageUrl) : null;
}

/**
 * Load art for a subscribed show or episode. An episode falls back to its show.
 * Return null when none exists. Throw the last fetch failure when art exists but none loads.
 */
export async function loadPodcastCover(
    userId: string,
    type: "podcast" | "podcastEpisode",
    id: string,
): Promise<CoverImage | null> {
    const candidates =
        type === "podcast"
            ? await loadShowArt(userId, id)
            : await loadEpisodeArt(userId, id);
    let failure: unknown;
    for (const art of candidates) {
        try {
            const image = await openArt(art);
            if (image) return image;
        } catch (error) {
            failure = error;
        }
    }
    if (failure) throw failure;
    return null;
}
