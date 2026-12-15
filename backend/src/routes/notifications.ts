import { Router, Request, Response } from "express";
import { logger } from "../utils/logger";
import { notificationService } from "../services/notificationService";
import { requireAdmin, requireAuth } from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import { prisma } from "../utils/db";
import { retryFailedDownload } from "../services/download/notificationRetry";
import { withDownloadActions } from "../services/download/cancellation";
import {
    sendRouteError,
    sendInternalRouteError,
} from "../utils/routeErrorResponse";
import {
    ACTIVE_DOWNLOAD_JOB_STATUSES,
    TERMINAL_DOWNLOAD_JOB_STATUSES,
} from "../services/downloadJobStatus";

const router = Router();

/**
 * @openapi
 * /api/notifications:
 *   get:
 *     summary: Get all uncleared notifications
 *     description: Returns all uncleared notifications for the current user
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of notifications
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *       401:
 *         description: Not authenticated
 */
router.get(
    "/",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            logger.debug(
                `[Notifications] Fetching notifications for user ${
                    req.user!.id
                }`,
            );
            const notifications = await notificationService.getForUser(
                req.user!.id,
            );
            logger.debug(
                `[Notifications] Found ${notifications.length} notifications`,
            );
            res.json(notifications);
        } catch (error: any) {
            logger.error("Error fetching notifications:", error);
            sendInternalRouteError(res, "Failed to fetch notifications");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/unread-count:
 *   get:
 *     summary: Get unread notification count
 *     description: Returns the count of unread notifications for the current user
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Unread count
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 count:
 *                   type: integer
 *       401:
 *         description: Not authenticated
 */
router.get(
    "/unread-count",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const count = await notificationService.getUnreadCount(
                req.user!.id,
            );
            res.json({ count });
        } catch (error: any) {
            logger.error("Error fetching unread count:", error);
            sendInternalRouteError(res, "Failed to fetch unread count");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/{id}/read:
 *   post:
 *     summary: Mark a notification as read
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Notification ID
 *     responses:
 *       200:
 *         description: Notification marked as read
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/:id/read",
    requireAuth,
    asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
        try {
            await notificationService.markAsRead(req.params.id, req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error marking notification as read:", error);
            sendInternalRouteError(res, "Failed to mark notification as read");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/read-all:
 *   post:
 *     summary: Mark all notifications as read
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: All notifications marked as read
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/read-all",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            await notificationService.markAllAsRead(req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error marking all notifications as read:", error);
            sendInternalRouteError(
                res,
                "Failed to mark all notifications as read",
            );
        }
    }),
);

/**
 * @openapi
 * /api/notifications/{id}/clear:
 *   post:
 *     summary: Clear a notification
 *     description: Dismiss a single notification by ID
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Notification ID
 *     responses:
 *       200:
 *         description: Notification cleared
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/:id/clear",
    requireAuth,
    asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
        try {
            await notificationService.clear(req.params.id, req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing notification:", error);
            sendInternalRouteError(res, "Failed to clear notification");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/clear-all:
 *   post:
 *     summary: Clear all notifications
 *     description: Dismiss all notifications for the current user
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: All notifications cleared
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/clear-all",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            await notificationService.clearAll(req.user!.id);
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing all notifications:", error);
            sendInternalRouteError(res, "Failed to clear all notifications");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/downloads/history:
 *   get:
 *     summary: Get download history
 *     description: Returns completed/failed downloads that haven't been cleared, deduplicated by album subject (most recent entry per album). Limited to 50 results.
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of completed/failed download jobs
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *       401:
 *         description: Not authenticated
 */
router.get(
    "/downloads/history",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const downloads = await prisma.downloadJob.findMany({
                where: {
                    userId: req.user!.id,
                    status: { in: TERMINAL_DOWNLOAD_JOB_STATUSES },
                    cleared: false,
                },
                orderBy: { updatedAt: "desc" },
                take: 100, // Fetch more to account for duplicates
            });

            // Deduplicate by subject - keep only the most recent entry per album
            const seen = new Set<string>();
            const deduplicated = downloads.filter((download) => {
                if (seen.has(download.subject)) {
                    return false; // Skip duplicate
                }
                seen.add(download.subject);
                return true; // Keep first occurrence (most recent due to ordering)
            });

            // Return top 50 after deduplication
            res.json(deduplicated.slice(0, 50));
        } catch (error: any) {
            logger.error("Error fetching download history:", error);
            sendInternalRouteError(res, "Failed to fetch download history");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/downloads/active:
 *   get:
 *     summary: Get active downloads
 *     description: Returns up to 200 visible pending or processing jobs, newest first, with cancelAction (cancel, pending, retry, finished, shared, lidarr or unavailable)
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of active download jobs
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *       401:
 *         description: Not authenticated
 */
router.get(
    "/downloads/active",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            const downloads = await prisma.downloadJob.findMany({
                where: {
                    userId: req.user!.id,
                    status: { in: ACTIVE_DOWNLOAD_JOB_STATUSES },
                    cleared: false,
                },
                orderBy: { createdAt: "desc" },
                take: 200,
            });
            res.json(await withDownloadActions(downloads));
        } catch (error: any) {
            logger.error("Error fetching active downloads:", error);
            sendInternalRouteError(res, "Failed to fetch active downloads");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/downloads/{id}/clear:
 *   post:
 *     summary: Dismiss a running job or history entry from Activity
 *     description: Hides a running or finished entry for its owner. Pending jobs remain visible for queue recovery. Provider work continues.
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Download job ID
 *     responses:
 *       200:
 *         description: Download cleared
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: No dismissible job belongs to the caller
 */
router.post(
    "/downloads/:id/clear",
    requireAuth,
    asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
        try {
            const result = await prisma.downloadJob.updateMany({
                where: {
                    id: req.params.id,
                    userId: req.user!.id,
                    status: {
                        in: [...TERMINAL_DOWNLOAD_JOB_STATUSES, "processing"],
                    },
                },
                data: { cleared: true },
            });
            if (!result.count)
                return sendRouteError(
                    res,
                    404,
                    "Download not found or not dismissible",
                );
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing download:", error);
            sendInternalRouteError(res, "Failed to clear download");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/downloads/clear-all:
 *   post:
 *     summary: Clear all downloads from history
 *     description: Marks all completed/failed/exhausted download jobs as cleared
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: All downloads cleared
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *       401:
 *         description: Not authenticated
 */
router.post(
    "/downloads/clear-all",
    requireAuth,
    asyncHandler(async (req: Request, res: Response) => {
        try {
            await prisma.downloadJob.updateMany({
                where: {
                    userId: req.user!.id,
                    status: { in: TERMINAL_DOWNLOAD_JOB_STATUSES },
                    cleared: false,
                },
                data: { cleared: true },
            });
            res.json({ success: true });
        } catch (error: any) {
            logger.error("Error clearing all downloads:", error);
            sendInternalRouteError(res, "Failed to clear all downloads");
        }
    }),
);

/**
 * @openapi
 * /api/notifications/downloads/{id}/retry:
 *   post:
 *     summary: Retry a failed download (admin only)
 *     description: Retries a failed or exhausted download job owned by this admin. Pending tracks must still belong to the same playlist. Generic album work is queued for serialized background processing through the configured download source. Validation failures, artist retries, and pending-track or spotify_import preconditions can still return a domain result with success false.
 *     tags: [Notifications]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Download job ID to retry
 *     responses:
 *       200:
 *         description: Retry initiated
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                   description: For generic album retries, true means the retry was scheduled rather than completed.
 *                 newJobId:
 *                   type: string
 *                   description: ID of the new download job created for the retry
 *                 error:
 *                   type: string
 *                   nullable: true
 *       400:
 *         description: Cannot retry - missing required metadata
 *       404:
 *         description: Download, owned playlist or pending track not found, or job not in failed state
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post(
    "/downloads/:id/retry",
    requireAuth,
    requireAdmin,
    asyncHandler(async (req: Request<{ id: string }>, res: Response) => {
        try {
            const result = await retryFailedDownload(
                req.params.id,
                req.user!.id,
            );
            if ("kind" in result)
                return sendRouteError(
                    res,
                    result.kind === "invalid" ? 400 : 404,
                    result.message,
                );
            return res.json(result);
        } catch {
            logger.child("NotificationRetry").error("Failed to retry download");
            return sendInternalRouteError(res, "Failed to retry download");
        }
    }),
);

export default router;
