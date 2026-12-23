import { Router } from "express";
import {
    prepareDeviceFile,
    readDevicePart,
    reconcileSavedFiles,
} from "../services/deviceTrackFile";
import { logger } from "../utils/logger";
import { sendRouteError, sendRouteFailure } from "../utils/routeErrorResponse";
import {
    MAX_RECONCILE_TRACKS,
    parsePartIndex,
    parsePartQuery,
    parsePrepareRequest,
    parseReconcileRequest,
} from "./offlineDeviceRequest";

/**
 * Device transfer routes. `offline.ts` mounts this router behind
 * `requireAuth`. None of these routes records a play.
 */
export const offlineDeviceRoutes = Router();

const PART_FAILURES = {
    missing: [404, "Track not available", "TRACK_NOT_AVAILABLE"],
    changed: [409, "The file changed. Prepare it again.", "FILE_CHANGED"],
    outOfRange: [416, "The file has no such part", "PART_OUT_OF_RANGE"],
} as const;

/**
 * @openapi
 * /api/offline/tracks/{id}/prepare:
 *   post:
 *     summary: Prepare the file of a local track for saving on a device
 *     description: >-
 *       Resolves or encodes the file and describes it. Only visible tracks that
 *       this server stores can be prepared. The call records no play.
 *       Encoding can outlast a proxy timeout. Repeat the call after a 504. It
 *       joins the encode that is still running.
 *     tags: [Offline]
 *     security:
 *       - apiKeyAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Track ID
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [quality]
 *             properties:
 *               quality:
 *                 type: string
 *                 enum: [original, high, medium, low]
 *     responses:
 *       200:
 *         description: Description of the file
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [trackId, version, byteLength, mimeType, quality, partSize, partCount]
 *               properties:
 *                 trackId:
 *                   type: string
 *                 version:
 *                   type: string
 *                   description: Opaque identity of the file. Send it with each part request.
 *                 byteLength:
 *                   type: integer
 *                 mimeType:
 *                   type: string
 *                 quality:
 *                   type: string
 *                   enum: [original, high, medium, low]
 *                   description: Quality of the file. It is "original" when the server serves the source file. Send this value with each part request.
 *                 partSize:
 *                   type: integer
 *                   description: Bytes in each part except the last
 *                 partCount:
 *                   type: integer
 *       400:
 *         description: Invalid quality
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Track not found, not stored on this server, or its file is missing
 */
offlineDeviceRoutes.post("/tracks/:id/prepare", async (req, res) => {
    const quality = parsePrepareRequest(req.body);
    if (!quality) return sendRouteError(res, 400, "Invalid quality");
    try {
        const file = await prepareDeviceFile(req.params.id, quality);
        if (!file) return sendRouteError(res, 404, "Track not available");
        return res.json(file);
    } catch (error) {
        return sendRouteFailure(res, logger, "prepare the track", error);
    }
});

/**
 * @openapi
 * /api/offline/tracks/{id}/parts/{index}:
 *   get:
 *     summary: Read one part of a prepared file
 *     description: >-
 *       Returns the bytes of one part. Every request checks authorization and
 *       the file version again. The call records no play.
 *     tags: [Offline]
 *     security:
 *       - apiKeyAuth: []
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Track ID
 *       - in: path
 *         name: index
 *         required: true
 *         schema:
 *           type: integer
 *           minimum: 0
 *         description: Zero-based part number
 *       - in: query
 *         name: quality
 *         required: true
 *         schema:
 *           type: string
 *           enum: [original, high, medium, low]
 *         description: The quality that the prepare call returned
 *       - in: query
 *         name: version
 *         required: true
 *         schema:
 *           type: string
 *         description: The version that the prepare call returned
 *     responses:
 *       200:
 *         description: Bytes of the part
 *         headers:
 *           X-Content-SHA256:
 *             description: SHA-256 digest of the returned bytes in lowercase hexadecimal
 *             schema:
 *               type: string
 *         content:
 *           application/octet-stream:
 *             schema:
 *               type: string
 *               format: binary
 *       400:
 *         description: Invalid quality or version
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Track not found, not stored on this server, or its file is missing
 *       409:
 *         description: The file changed. Discard the received parts and prepare the track again.
 *       416:
 *         description: The file has no such part
 */
offlineDeviceRoutes.get("/tracks/:id/parts/:index", async (req, res) => {
    res.set("Cache-Control", "no-store");
    const query = parsePartQuery(req.query);
    if (!query) return sendRouteError(res, 400, "Invalid quality or version");
    const index = parsePartIndex(req.params.index);
    try {
        const part =
            index === null
                ? ({ status: "outOfRange" } as const)
                : await readDevicePart({
                      ...query,
                      trackId: req.params.id,
                      index,
                  });
        if (part.status !== "ok") {
            const [status, message, code] = PART_FAILURES[part.status];
            return sendRouteError(res, status, message, { code });
        }
        res.set({
            "Content-Type": "application/octet-stream",
            "X-Content-SHA256": part.sha256,
            // A frontend on another origin must be able to verify the part.
            "Access-Control-Expose-Headers": "X-Content-SHA256",
        });
        return res.send(part.bytes);
    } catch (error) {
        return sendRouteFailure(res, logger, "read the track part", error);
    }
});

/**
 * @openapi
 * /api/offline/reconcile:
 *   post:
 *     summary: Compare files saved on a device with the library
 *     description: >-
 *       Reports the state of each saved file in request order. The call changes
 *       nothing on the server and reads no audio.
 *     tags: [Offline]
 *     security:
 *       - apiKeyAuth: []
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [tracks]
 *             properties:
 *               tracks:
 *                 type: array
 *                 maxItems: 500
 *                 items:
 *                   type: object
 *                   required: [trackId, version, quality]
 *                   properties:
 *                     trackId:
 *                       type: string
 *                     version:
 *                       type: string
 *                     quality:
 *                       type: string
 *                       enum: [original, high, medium, low]
 *     responses:
 *       200:
 *         description: State of each saved file
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [tracks]
 *               properties:
 *                 tracks:
 *                   type: array
 *                   items:
 *                     type: object
 *                     required: [trackId, quality, status]
 *                     properties:
 *                       trackId:
 *                         type: string
 *                       quality:
 *                         type: string
 *                         enum: [original, high, medium, low]
 *                       status:
 *                         type: string
 *                         enum: [ok, changed, removed]
 *                         description: >-
 *                           "changed" means that the recording was replaced.
 *                           "removed" means that the server no longer has it.
 *       400:
 *         description: Invalid body or more than 500 tracks
 *       401:
 *         description: Not authenticated
 */
offlineDeviceRoutes.post("/reconcile", async (req, res) => {
    const saved = parseReconcileRequest(req.body);
    if (!saved) {
        return sendRouteError(
            res,
            400,
            `Expected up to ${MAX_RECONCILE_TRACKS} saved tracks`,
        );
    }
    try {
        const statuses = await reconcileSavedFiles(saved);
        return res.json({
            tracks: saved.map(({ trackId, quality }, at) => ({
                trackId,
                quality,
                status: statuses[at],
            })),
        });
    } catch (error) {
        return sendRouteFailure(res, logger, "compare saved tracks", error);
    }
});
