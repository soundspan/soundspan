import type { Request, RequestHandler, Response } from "express";
import type { z } from "zod";
import { asyncHandler } from "../middleware/asyncHandler";
import { openTidalListener } from "../services/tidalCredentials";
import { hasTidalStatus } from "../services/tidalDeviceAuth";
import { tidalStreamingService as tidal } from "../services/tidalStreaming";
import {
    tidalBrowseResponses as replies,
    TidalBrowseSessionError,
    type TidalBrowseResult,
} from "../services/tidalBrowseResponses";
import {
    BrowseCacheBusy,
    BrowseResultCache,
} from "../services/browseResultCache";
import { logger } from "../utils/logger";
import { parseBoundedInt } from "../utils/queryParams";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";

const log = logger.child("TidalBrowse");
// Match the TIDAL client's per-host socket limit. Hits and joins need no new slot.
const cache = new BrowseResultCache<TidalBrowseResult>(64);

type Context = NonNullable<Awaited<ReturnType<typeof tidal.getBrowseContext>>>;

interface Selection {
    id: string;
    limit?: number;
}

interface Input extends Selection {
    listener: { userId: string; scope: string };
    quality: string;
}

interface Page {
    label: string;
    schema: z.ZodType<TidalBrowseResult>;
    load: (input: Input) => Promise<TidalBrowseResult>;
}

const pages = {
    home: {
        label: "home content",
        schema: replies.shelves,
        load: async ({ listener, quality }) => ({
            shelves: await tidal.getHomeShelves(listener, quality),
        }),
    },
    explore: {
        label: "explore content",
        schema: replies.shelves,
        load: async ({ listener, quality }) => ({
            shelves: await tidal.getExploreShelves(listener, quality),
        }),
    },
    genres: {
        label: "genres",
        schema: replies.genres,
        load: async ({ listener, quality }) => ({
            genres: await tidal.getGenres(listener, quality),
        }),
    },
    moods: {
        label: "moods",
        schema: replies.moods,
        load: async ({ listener, quality }) => ({
            moods: await tidal.getMoods(listener, quality),
        }),
    },
    mixes: {
        label: "mixes",
        schema: replies.mixes,
        load: async ({ listener, quality }) => ({
            mixes: await tidal.getMixes(listener, quality),
        }),
    },
    genrePlaylists: {
        label: "genre playlists",
        schema: replies.playlists,
        load: async ({ listener, id, quality }) => ({
            playlists: await tidal.getGenrePlaylists(listener, id, quality),
        }),
    },
    playlist: {
        label: "playlist",
        schema: replies.trackList,
        load: ({ listener, id, quality, limit }) =>
            tidal.getBrowsePlaylist(listener, id, quality, limit),
    },
    mix: {
        label: "mix",
        schema: replies.trackList,
        load: ({ listener, id, quality }) =>
            tidal.getBrowseMix(listener, id, quality),
    },
} satisfies Record<string, Page>;

type Kind = keyof typeof pages;

function selection(kind: Kind, req: Request): Selection | { error: string } {
    if (kind === "genrePlaylists") {
        const path = req.query.path;
        if (typeof path !== "string" || !path.trim())
            return { error: "path query parameter is required" };
        if (path.length > 200) return { error: "path parameter too long" };
        return { id: path };
    }
    if (kind !== "playlist" && kind !== "mix") return { id: "" };
    const { id } = req.params;
    if (typeof id !== "string" || !id)
        return { error: "TIDAL identifier is required" };
    if (kind === "mix") return { id };
    return {
        id,
        limit: parseBoundedInt(req.query.limit, 0, 0, 500) || undefined,
    };
}

function readPage(
    kind: Kind,
    target: Selection,
    { listener: userId, scope, quality }: Context,
) {
    const page: Page = pages[kind];
    const key = [scope, quality, kind, target.id, target.limit ?? "all"];
    return cache.read(key, page.schema, () =>
        page.load({ listener: { userId, scope }, quality, ...target }),
    );
}

function sessionStatus(error: unknown) {
    if (error instanceof TidalBrowseSessionError) return error.status;
    if (hasTidalStatus(error, 401)) return 403;
    if (hasTidalStatus(error, 409)) return 409;
    return null;
}

function failure(res: Response, kind: Kind, error: unknown) {
    const status = sessionStatus(error);
    if (status === 403)
        return sendRouteError(
            res,
            status,
            "TIDAL credentials not authenticated",
        );
    if (status === 409)
        return sendRouteError(res, status, "TIDAL session changed");
    if (error instanceof BrowseCacheBusy)
        return sendRouteError(res, 503, "TIDAL browse is busy");
    log.error("TIDAL browse request failed", { kind });
    return sendInternalRouteError(
        res,
        "Failed to fetch TIDAL " + pages[kind].label,
    );
}

/** Authenticate before consulting a listener's cached or in-flight TIDAL results. */
export function tidalBrowse(kind: Kind): RequestHandler {
    return asyncHandler(async (req, res) => {
        res.set("Cache-Control", "private, no-store");
        try {
            const userId = req.user?.id;
            if (!userId) return sendRouteError(res, 401, "Not authenticated");
            const [enabled, available] = await Promise.all([
                tidal.isEnabled(),
                tidal.isAvailable(),
            ]);
            if (!enabled || !available)
                return sendRouteError(
                    res,
                    403,
                    "TIDAL integration is not enabled or not available",
                );
            const listener = await openTidalListener(userId);
            if (!listener) throw new TidalBrowseSessionError(403);
            const context = await tidal
                .getBrowseContext(userId, listener)
                .catch((error: unknown) => {
                    if (
                        error instanceof BrowseCacheBusy ||
                        error instanceof TidalBrowseSessionError
                    )
                        throw error;
                    log.warn("TIDAL browse status unavailable");
                    return null;
                });
            if (!context) throw new TidalBrowseSessionError(403);
            const target = selection(kind, req);
            if ("error" in target)
                return sendRouteError(res, 400, target.error);
            const data = await readPage(kind, target, context);
            return res.json({ ...data, source: "tidal" });
        } catch (error) {
            return failure(res, kind, error);
        }
    });
}

/** Clear the process-local snapshot cache and retire existing fills for test isolation. */
export function _resetTidalBrowseCache() {
    cache.clear();
}
