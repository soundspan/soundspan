import { Router, Request, Response } from "express";
import { z } from "zod";
import { requireAuth } from "../middleware/auth";
import { playlistImportService } from "../services/playlistImportService";
import { importJobStore } from "../services/importJobStore";
import { genericImportJobRunner } from "../services/genericImportJobRunner";
import { logger } from "../utils/logger";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { importErrorSummary } from "../services/playlistImportErrors";
import { M3UInputError } from "../services/m3uParser";
import { playlistPreviewSchema } from "../services/playlistImportPreview";

const router = Router();

const log = logger.child("PlaylistImport");
const urlSchema = z.object({ url: z.url() });
const optionalName = z.string().min(1).max(200).optional();
const submitJobSchema = urlSchema.extend({ name: optionalName });
const executeSchema = z.object({
    name: optionalName,
    previewData: playlistPreviewSchema,
});

function importFailure(res: Response, operation: string, error: unknown) {
    const message = `Failed to ${operation}`;
    log.error(message, importErrorSummary(error));
    return sendInternalRouteError(res, message);
}

const PREVIEW_MESSAGES = [
    "Spotify playlist not found",
    "Deezer playlist not found",
    "Tidal playlist not found",
    "Tidal import requires authentication",
];

function previewFailure(res: Response, error: unknown) {
    if (!(error instanceof Error))
        return importFailure(res, "preview import", error);

    // Preserve known provider guidance without forwarding transport diagnostics.
    const known = PREVIEW_MESSAGES.find((message) => error.message === message);
    if (known) return sendRouteError(res, 400, known);
    if (error.message.includes("Unsupported"))
        return sendRouteError(res, 400, "Unsupported playlist URL");
    if (error.message.includes("not found"))
        return sendRouteError(res, 400, "Playlist not found");
    if (error.message.includes("requires authentication"))
        return sendRouteError(
            res,
            400,
            "Playlist import requires authentication",
        );
    if (
        /ECONNREFUSED|ETIMEDOUT|fetch failed|status code 5/.test(error.message)
    ) {
        log.warn("External service unavailable", importErrorSummary(error));
        return sendRouteError(res, 502, "External service unavailable");
    }
    return importFailure(res, "preview import", error);
}

const TERMINAL_JOB_STATUSES = new Set(["completed", "failed", "cancelled"]);

function buildNormalizedSource(sourceType: string, sourceId: string): string {
    return `${sourceType.trim().toLowerCase()}:${sourceId.trim()}`;
}

function toDefaultPlaylistName(sourceType: string): string {
    const normalized = sourceType.trim().toLowerCase();
    return `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)} import`;
}

/**
 * @openapi
 * /api/import/preview:
 *   post:
 *     summary: Preview playlist import — resolve all tracks without creating playlist
 *     tags: [Import]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               url:
 *                 type: string
 *                 description: Spotify, Deezer, YouTube Music, or Tidal playlist URL
 *     responses:
 *       200:
 *         description: Track resolution preview
 *       400:
 *         description: Invalid or unsupported URL, missing playlist or missing provider authorization
 *       401:
 *         description: Not authenticated
 *       502:
 *         description: External service unavailable
 */
/**
 * @openapi
 * /api/import/jobs:
 *   post:
 *     summary: Submit a background generic import job for a provider URL
 *     tags: [Import]
 *     responses:
 *       200:
 *         description: Existing active job returned for duplicate source submissions
 *       202:
 *         description: New generic import job created
 */
router.post("/jobs", requireAuth, async (req: Request, res: Response) => {
    try {
        const parsed = submitJobSchema.safeParse(req.body);
        if (!parsed.success) {
            return res
                .status(400)
                .json({ error: "Valid playlist URL is required" });
        }

        const parsedSource = playlistImportService.parseSourceUrl(
            parsed.data.url,
        );
        if (!parsedSource) {
            return res.status(400).json({ error: "Unsupported playlist URL" });
        }

        const userId = req.user!.id;
        const normalizedSource = buildNormalizedSource(
            parsedSource.source,
            parsedSource.id,
        );
        const existingJob = await importJobStore.findActiveJobForSource(
            userId,
            normalizedSource,
        );

        if (existingJob) {
            return res.status(200).json({
                deduped: true,
                job: existingJob,
            });
        }

        const job = await importJobStore.createJob({
            userId,
            sourceType: parsedSource.source,
            sourceId: parsedSource.id,
            sourceUrl: parsed.data.url,
            playlistName: toDefaultPlaylistName(parsedSource.source),
            requestedPlaylistName: parsed.data.name,
            status: "pending",
            progress: 0,
            summary: {
                total: 0,
                local: 0,
                youtube: 0,
                tidal: 0,
                unresolved: 0,
            },
        });

        genericImportJobRunner.enqueue(job.id);

        res.status(202).json({
            deduped: false,
            job,
        });
    } catch (error) {
        importFailure(res, "submit import job", error);
    }
});

/**
 * @openapi
 * /api/import/jobs:
 *   get:
 *     summary: List generic import jobs for the current user
 *     tags: [Import]
 *     responses:
 *       200:
 *         description: User-scoped import jobs
 */
router.get("/jobs", requireAuth, async (req: Request, res: Response) => {
    try {
        const jobs = await importJobStore.listJobsForUser(req.user!.id);
        res.json({ jobs });
    } catch (error) {
        importFailure(res, "list import jobs", error);
    }
});

/**
 * @openapi
 * /api/import/jobs/{jobId}:
 *   get:
 *     summary: Get a generic import job by id
 *     tags: [Import]
 *     responses:
 *       200:
 *         description: Job status payload
 *       403:
 *         description: Not authorized to view this job
 *       404:
 *         description: Import job not found
 */
router.get(
    "/jobs/:jobId",
    requireAuth,
    async (req: Request<{ jobId: string }>, res: Response) => {
        try {
            const job = await importJobStore.getJob(req.params.jobId);
            if (!job) {
                return res.status(404).json({ error: "Import job not found" });
            }
            if (job.userId !== req.user!.id) {
                return res
                    .status(403)
                    .json({ error: "Not authorized to view this import job" });
            }

            res.json({ job });
        } catch (error) {
            importFailure(res, "load import job", error);
        }
    },
);

/**
 * @openapi
 * /api/import/jobs/reconnect:
 *   post:
 *     summary: Reconnect to an active generic import job by source URL
 *     tags: [Import]
 *     responses:
 *       200:
 *         description: Active generic import job
 *       404:
 *         description: No active job found for source
 */
router.post(
    "/jobs/reconnect",
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const parsed = urlSchema.safeParse(req.body);
            if (!parsed.success) {
                return res
                    .status(400)
                    .json({ error: "Valid playlist URL is required" });
            }

            const parsedSource = playlistImportService.parseSourceUrl(
                parsed.data.url,
            );
            if (!parsedSource) {
                return res
                    .status(400)
                    .json({ error: "Unsupported playlist URL" });
            }

            const normalizedSource = buildNormalizedSource(
                parsedSource.source,
                parsedSource.id,
            );
            const job = await importJobStore.findActiveJobForSource(
                req.user!.id,
                normalizedSource,
            );

            if (!job) {
                return res
                    .status(404)
                    .json({ error: "No active import job found for source" });
            }

            res.json({ job });
        } catch (error) {
            importFailure(res, "reconnect import job", error);
        }
    },
);

/**
 * @openapi
 * /api/import/jobs/{jobId}/cancel:
 *   post:
 *     summary: Cancel an active generic import job
 *     tags: [Import]
 *     responses:
 *       200:
 *         description: Cancelled job payload
 *       403:
 *         description: Not authorized to cancel this job
 *       404:
 *         description: Import job not found
 *       409:
 *         description: Job already terminal
 */
router.post(
    "/jobs/:jobId/cancel",
    requireAuth,
    async (req: Request<{ jobId: string }>, res: Response) => {
        try {
            const job = await importJobStore.getJob(req.params.jobId);
            if (!job) {
                return res.status(404).json({ error: "Import job not found" });
            }
            if (job.userId !== req.user!.id) {
                return res.status(403).json({
                    error: "Not authorized to cancel this import job",
                });
            }
            if (TERMINAL_JOB_STATUSES.has(job.status)) {
                return res.status(409).json({
                    error: `Import job already ${job.status}`,
                });
            }

            const cancelledJob = await importJobStore.updateJob(job.id, {
                status: "cancelling",
                error: "Cancelled by user",
            });
            res.json({ job: cancelledJob });
        } catch (error) {
            importFailure(res, "cancel import job", error);
        }
    },
);

const m3uPreviewSchema = z.object({
    name: optionalName,
    content: z.string().min(1),
});

const M3U_CONTENT_MAX_BYTES = 2_000_000;

/**
 * @openapi
 * /api/import/m3u/preview:
 *   post:
 *     summary: Preview an M3U/M3U8 playlist file import against the local library
 *     tags: [Import]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - content
 *             properties:
 *               name:
 *                 type: string
 *                 description: Playlist name (defaults to "M3U import")
 *               content:
 *                 type: string
 *                 description: Raw M3U/M3U8 file content
 *     responses:
 *       200:
 *         description: Track resolution preview with local-library matching
 *       400:
 *         description: Missing or oversized content, null bytes or more than 10,000 entries
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/m3u/preview",
    requireAuth,
    async (req: Request, res: Response) => {
        try {
            const parsed = m3uPreviewSchema.safeParse(req.body);
            if (!parsed.success) {
                return res
                    .status(400)
                    .json({ error: "Playlist file content is required" });
            }

            if (parsed.data.content.length > M3U_CONTENT_MAX_BYTES) {
                return res
                    .status(400)
                    .json({ error: "Playlist file content is too large" });
            }

            const playlistName = parsed.data.name || "M3U import";
            const result = await playlistImportService.previewM3UImport(
                playlistName,
                parsed.data.content,
            );
            res.json(result);
        } catch (error) {
            if (error instanceof M3UInputError)
                return sendRouteError(res, 400, "Invalid M3U playlist content");
            importFailure(res, "preview M3U import", error);
        }
    },
);

router.post("/preview", requireAuth, async (req: Request, res: Response) => {
    try {
        const parsed = urlSchema.safeParse(req.body);
        if (!parsed.success) {
            return res
                .status(400)
                .json({ error: "Valid playlist URL is required" });
        }

        const userId = req.user!.id;
        const result = await playlistImportService.previewImport(
            userId,
            parsed.data.url,
        );
        res.json(result);
    } catch (error) {
        previewFailure(res, error);
    }
});

/**
 * @openapi
 * /api/import/execute:
 *   post:
 *     summary: Execute playlist import — create playlist from preview data
 *     tags: [Import]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - previewData
 *             properties:
 *               previewData:
 *                 type: object
 *                 description: Provider or M3U preview. Positions and counts are nonnegative integers. Confidence is between 0 and 100.
 *                 properties:
 *                   playlistName:
 *                     type: string
 *                   resolved:
 *                     type: array
 *                     items:
 *                       type: object
 *                   summary:
 *                     type: object
 *               name:
 *                 type: string
 *                 description: Custom playlist name (uses source name if omitted)
 *     responses:
 *       200:
 *         description: Created playlist details
 *       400:
 *         description: Invalid request body
 *       401:
 *         description: Not authenticated
 */
router.post("/execute", requireAuth, async (req: Request, res: Response) => {
    try {
        const parsed = executeSchema.safeParse(req.body);
        if (!parsed.success) {
            return res
                .status(400)
                .json({ error: "Valid previewData is required" });
        }

        const userId = req.user!.id;
        const result = await playlistImportService.importPlaylist(
            userId,
            parsed.data.previewData,
            parsed.data.name,
        );
        res.json(result);
    } catch (error) {
        if (
            error instanceof Error &&
            error.message.includes("Invalid track reference")
        ) {
            return sendRouteError(res, 400, "Invalid track reference");
        }
        importFailure(res, "execute import", error);
    }
});

export default router;
