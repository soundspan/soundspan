import { Router, type Request, type Response } from "express";
import { asyncHandler } from "../../middleware/asyncHandler";
import { normalizeTrackPreferenceSignal } from "../../services/trackPreference";
import { formatTrackPreferenceResponse } from "../../services/libraryTrackPreferences";
import {
    clearRemoteTrackPreference,
    findRemoteTrackRow,
    loadRemoteTrackPreference,
    saveRemoteTrackPreference,
    type RemoteTrackIdentity,
} from "../../services/remoteTrackPreference";
import { sendRouteError } from "../../utils/routeErrorResponse";
import { trackMappingService } from "../../services/trackMappingService";
import { resolveRemoteTrackMetadataForRequest } from "../../services/remoteTrackMetadataResolver";

/**
 * Router segment for remoteTracks routes registered at this position.
 */
export const remoteTracksRouter = Router();
// ── Remote Track Preference (YT Music / TIDAL) ─────────────────

/** Largest value of the integer column that stores TIDAL ids. */
const MAX_TIDAL_ID = 2_147_483_647;
const INVALID_ID_ERROR =
    "Invalid remote track ID. Use yt:videoId or tidal:trackId format.";

function parseRemoteTrackId(compositeId: string): RemoteTrackIdentity | null {
    if (compositeId.startsWith("yt:")) {
        const videoId = compositeId.slice(3).trim();
        return videoId.length > 0 ? { provider: "youtube", videoId } : null;
    }
    if (compositeId.startsWith("tidal:")) {
        const digits = compositeId.slice(6).trim();
        const tidalId = Number(digits);
        return /^[1-9]\d*$/.test(digits) && tidalId <= MAX_TIDAL_ID
            ? { provider: "tidal", tidalId }
            : null;
    }
    return null;
}

/**
 * @openapi
 * /api/library/remote-tracks/{id}/preference:
 *   get:
 *     summary: Get preference for a remote (YT/TIDAL) track
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: "Composite track ID (yt:videoId or tidal:trackId)"
 *     responses:
 *       200:
 *         description: Remote track preference state
 *       400:
 *         description: Invalid remote track ID format
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles GET /api/library/remote-tracks/:id/preference.
 */
export async function handleGetRemoteTrackPreference(
    req: Request<{ id: string }>,
    res: Response,
) {
    const userId = req.user?.id;
    if (!userId) {
        return sendRouteError(res, 401, "Authentication required");
    }

    const identity = parseRemoteTrackId(req.params.id);
    if (!identity) return sendRouteError(res, 400, INVALID_ID_ERROR);

    const preference = await loadRemoteTrackPreference(userId, identity);
    res.json(formatTrackPreferenceResponse(req.params.id, preference));
}

remoteTracksRouter.get(
    "/remote-tracks/:id/preference",
    asyncHandler(handleGetRemoteTrackPreference),
);

type RemotePreferenceMetadata = {
    title?: string;
    artist?: string;
    album?: string;
    thumbnailUrl?: string;
    duration?: number;
    isrc?: string;
};

function readRemotePreferenceMetadata(body: unknown): RemotePreferenceMetadata {
    if (typeof body !== "object" || body === null) return {};
    const requestBody = body as { metadata?: unknown };
    const source =
        typeof requestBody.metadata === "object" &&
        requestBody.metadata !== null
            ? requestBody.metadata
            : body;
    return source as RemotePreferenceMetadata;
}

/** Store the song itself, so that a signal can refer to it. */
async function ensureRemoteTrack(
    identity: RemoteTrackIdentity,
    userId: string,
    metadata: RemotePreferenceMetadata,
) {
    const resolved = await resolveRemoteTrackMetadataForRequest({
        ...identity,
        userId,
        fetchArtworkIfMissing: true,
        metadata,
    });
    return identity.provider === "tidal"
        ? trackMappingService.ensureRemoteTrack({ ...identity, ...resolved })
        : trackMappingService.ensureRemoteTrack({
              ...identity,
              title: resolved.title,
              artist: resolved.artist,
              album: resolved.album,
              duration: resolved.duration,
              thumbnailUrl: resolved.thumbnailUrl,
          });
}

/**
 * @openapi
 * /api/library/remote-tracks/{id}/preference:
 *   post:
 *     summary: Set preference for a remote (YT/TIDAL) track
 *     description: A song has at most one signal. `thumbs_down` keeps it out of the user's recommendations and removes a like. `clear` removes either.
 *     tags: [Library]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: "Composite track ID (yt:videoId or tidal:trackId)"
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - signal
 *             properties:
 *               signal:
 *                 type: string
 *                 enum: [thumbs_up, thumbs_down, clear]
 *               metadata:
 *                 type: object
 *                 properties:
 *                   title:
 *                     type: string
 *                   artist:
 *                     type: string
 *                   album:
 *                     type: string
 *                   thumbnailUrl:
 *                     type: string
 *                   duration:
 *                     type: integer
 *     responses:
 *       200:
 *         description: Updated remote track preference
 *       400:
 *         description: Invalid remote track ID or signal
 *       401:
 *         description: Not authenticated
 */
/**
 * Handles POST /api/library/remote-tracks/:id/preference.
 */
export async function handleSetRemoteTrackPreference(
    req: Request<{ id: string }>,
    res: Response,
) {
    const userId = req.user?.id;
    if (!userId) {
        return sendRouteError(res, 401, "Authentication required");
    }

    const identity = parseRemoteTrackId(req.params.id);
    if (!identity) return sendRouteError(res, 400, INVALID_ID_ERROR);

    const signal = normalizeTrackPreferenceSignal(
        req.body?.signal ?? req.body?.score ?? req.body?.action,
    );
    if (!signal) {
        return res.status(400).json({
            error: "Invalid preference signal. Use thumbs_up, thumbs_down, or clear.",
        });
    }

    if (signal === "clear") {
        const cleared = await clearRemoteTrackPreference(userId, identity);
        return res.json(formatTrackPreferenceResponse(req.params.id, cleared));
    }

    // A like can repair the stored facts of a song. A dislike needs only its row.
    const known =
        signal === "thumbs_down" ? await findRemoteTrackRow(identity) : null;
    const row =
        known ??
        (await ensureRemoteTrack(
            identity,
            userId,
            readRemotePreferenceMetadata(req.body),
        ));
    const saved = await saveRemoteTrackPreference(
        userId,
        row,
        signal,
        new Date(),
    );
    res.json(formatTrackPreferenceResponse(req.params.id, saved));
}

remoteTracksRouter.post(
    "/remote-tracks/:id/preference",
    asyncHandler(handleSetRemoteTrackPreference),
);
