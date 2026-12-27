import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import {
    buildArtistNameQueue,
    buildArtistQueue,
} from "../../services/libraryRadioArtistQueue";
import {
    loadDecadeRadioAggregates,
    loadGenreRadioAggregates,
} from "../../services/libraryRadioCache";
import {
    buildAllQueue,
    buildLikedQueue,
    buildMoodQueue,
} from "../../services/libraryRadioPoolQueues";
import {
    finishRadioQueue,
    type RadioQueueInput,
    type RadioStation,
} from "../../services/libraryRadioQueue";
import {
    buildPlaylistQueue,
    buildTracksQueue,
} from "../../services/libraryRadioSeededQueues";
import {
    isLibraryRadioPlaylistType,
    selectLibraryRadioStationTracks,
} from "../../services/libraryRadioStationSelection";
import { buildVibeQueue } from "../../services/libraryRadioVibeQueue";
import { MAX_LIMIT } from "../../utils/libraryRouteSupport";
import { sendRouteError } from "../../utils/routeErrorResponse";

/**
 * Router segment for radio routes registered at this position.
 */
export const radioRouter = Router();

/**
 * @openapi
 * /api/library/genres:
 *   get:
 *     summary: Get list of genres in the library with track counts
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of genres with track counts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 genres:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       genre:
 *                         type: string
 *                       count:
 *                         type: integer
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles GET /api/library/genres.
 */
export async function handleGetGenres(req: Request, res: Response) {
    const genres = await loadGenreRadioAggregates();
    res.json({ genres });
}

radioRouter.get("/genres", asyncHandler(handleGetGenres));

/**
 * @openapi
 * /api/library/decades:
 *   get:
 *     summary: Get available decades in the library with track counts
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of decades with track counts (only decades with 15+ tracks)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 decades:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       decade:
 *                         type: integer
 *                         example: 1990
 *                       count:
 *                         type: integer
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles GET /api/library/decades.
 */
export async function handleGetDecades(req: Request, res: Response) {
    const decades = await loadDecadeRadioAggregates();
    res.json({ decades });
}

radioRouter.get("/decades", asyncHandler(handleGetDecades));

const ALL_STATION: RadioStation = {
    name: "all",
    build: buildAllQueue,
    keepsOrder: false,
    limitsArtists: false,
    recommends: true,
};

const ARTIST_STATION: RadioStation = {
    ...ALL_STATION,
    name: "artist",
    build: buildArtistQueue,
    limitsArtists: true,
};

/**
 * Radio types with their own builder. `selectLibraryRadioStationTracks` serves
 * the generated station types. Any other type plays all songs.
 */
const RADIO_STATIONS: ReadonlyMap<string, RadioStation> = new Map([
    [
        "liked",
        {
            ...ALL_STATION,
            name: "liked",
            build: buildLikedQueue,
            keepsOrder: true,
            recommends: false,
        },
    ],
    ["mood", { ...ALL_STATION, name: "mood", build: buildMoodQueue }],
    ["artist", ARTIST_STATION],
    ["artist-name", { ...ARTIST_STATION, build: buildArtistNameQueue }],
    [
        "vibe",
        {
            ...ALL_STATION,
            name: "vibe",
            build: buildVibeQueue,
            keepsOrder: true,
        },
    ],
    [
        "playlist",
        {
            ...ALL_STATION,
            name: "playlist",
            build: buildPlaylistQueue,
            keepsOrder: true,
        },
    ],
    [
        "tracks",
        {
            ...ALL_STATION,
            name: "tracks",
            build: buildTracksQueue,
            keepsOrder: true,
        },
    ],
]);

/** Read the radio type and the builder input from a request. */
function parseRadioRequest(req: Request): {
    type: string;
    input: RadioQueueInput;
} {
    const { type, value, limit = "50" } = req.query;
    const radioType = typeof type === "string" ? type : "";
    const parsedLimit = Number.parseInt(String(limit), 10);
    const requestedLimit =
        Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
    return {
        type: radioType,
        input: {
            value: typeof value === "string" ? value : undefined,
            limit: Math.min(
                requestedLimit,
                radioType === "liked" ? MAX_LIMIT : 100,
            ),
            userId: req.user?.id,
        },
    };
}

/**
 * @openapi
 * /api/library/radio:
 *   get:
 *     summary: Get tracks for a library-based radio station
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: query
 *         name: type
 *         required: true
 *         schema:
 *           type: string
 *           enum: [all, liked, discovery, favorites, decade, genre, mood, workout, artist, artist-name, vibe]
 *         description: Radio station type
 *       - in: query
 *         name: value
 *         schema:
 *           type: string
 *         description: Value for the radio type (e.g. decade year, genre name, artist ID, track ID)
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *           default: 50
 *         description: Number of tracks to return
 *     responses:
 *       200:
 *         description: Radio tracks queue
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 tracks:
 *                   type: array
 *                   items:
 *                     type: object
 *                 sourceFeatures:
 *                   type: object
 *                   description: Source track audio features (only for vibe mode)
 *       400:
 *         description: Radio type is required
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles GET /api/library/radio.
 */
export async function handleGetRadio(req: Request, res: Response) {
    const { type, input } = parseRadioRequest(req);
    if (!type) {
        return sendRouteError(res, 400, "Radio type is required");
    }
    if (isLibraryRadioPlaylistType(type)) {
        const selection = await selectLibraryRadioStationTracks({
            ...input,
            type,
            userId: input.userId ?? "",
        });
        return res.json(selection);
    }

    const station = RADIO_STATIONS.get(type) ?? ALL_STATION;
    const picks = await station.build(input);
    if (!picks.ok) {
        return sendRouteError(res, picks.status, picks.message);
    }
    res.json(await finishRadioQueue(station, input, picks));
}

radioRouter.get("/radio", asyncHandler(handleGetRadio));
