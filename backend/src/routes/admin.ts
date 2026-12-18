import { Request, Response, Router } from "express";
import {
    generateQueueDashboardToken,
    QUEUE_DASHBOARD_TTL_SECONDS,
    requireAdmin,
    requireAuth,
} from "../middleware/auth";
import {
    queueDashboardCookieName,
    queueDashboardCookieOptions,
} from "../middleware/queueDashboardCookie";
import { isQueueDashboardPath } from "../middleware/queueDashboardPath";
import { asyncHandler } from "../middleware/asyncHandler";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import {
    ENCRYPTED_SETTINGS_COLUMNS,
    isV2Envelope,
    type EncryptedModelName,
} from "../utils/encryptedColumns";
import { getPepperFingerprint, isHashedApiKey } from "../utils/apiKeyHash";
import { config } from "../config";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import {
    handlePurgeRemovedStatus,
    handlePurgeRemovedTracksNow,
} from "./adminLibraryHealthPurge";

const router = Router();

router.use((req, _res, next) => {
    if (isQueueDashboardPath(req.path)) return next("router");
    next();
});
router.use(requireAuth, requireAdmin);

async function createQueueDashboardSession(
    req: Request,
    res: Response,
): Promise<Response> {
    try {
        const user = await prisma.user.findUnique({
            where: { id: req.user!.id },
            select: { id: true, tokenVersion: true },
        });
        if (!user) {
            return sendRouteError(res, 401, "Not authenticated", {
                code: "AUTH_REQUIRED",
            });
        }
        const token = generateQueueDashboardToken(user);
        res.cookie(
            queueDashboardCookieName(req),
            token,
            queueDashboardCookieOptions(req, QUEUE_DASHBOARD_TTL_SECONDS),
        );
        return res.status(204).end();
    } catch (error) {
        logger.error("Create queue dashboard session error:", error);
        return sendInternalRouteError(
            res,
            "Failed to create queue dashboard session",
        );
    }
}

function deleteQueueDashboardSession(req: Request, res: Response): Response {
    res.clearCookie(
        queueDashboardCookieName(req),
        queueDashboardCookieOptions(req, QUEUE_DASHBOARD_TTL_SECONDS),
    );
    return res.status(204).end();
}

/**
 * @openapi
 * /api/admin/queues/session:
 *   post:
 *     summary: Create temporary queue dashboard access
 *     description: Sets an HttpOnly, SameSite=Strict cookie scoped to /api/admin/queues. The purpose-bound credential expires after 15 minutes.
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }, { apiKeyAuth: [] }]
 *     responses:
 *       204:
 *         description: Queue dashboard access created
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Queue dashboard access could not be created
 *   delete:
 *     summary: Close temporary queue dashboard access
 *     description: Clears the queue dashboard cookie with the same narrow path and browser-security attributes.
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }, { apiKeyAuth: [] }]
 *     responses:
 *       204:
 *         description: Queue dashboard access closed
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Queue dashboard access could not be closed
 */
router.post("/queues/session", asyncHandler(createQueueDashboardSession));
router.delete("/queues/session", (req, res) =>
    deleteQueueDashboardSession(req, res),
);

// Per-model row fetchers for the secrets-status check. Keyed by the same model
// names as ENCRYPTED_SETTINGS_COLUMNS so the column inventory stays the single
// source of truth; the `select` is driven by that inventory at call time.
const ENCRYPTED_MODEL_QUERIERS: Record<
    EncryptedModelName,
    (select: Record<string, boolean>) => Promise<Array<Record<string, unknown>>>
> = {
    appPassword: (select) => prisma.appPassword.findMany({ select }),
    federationPeer: (select) => prisma.federationPeer.findMany({ select }),
    scrobbleConnection: (select) =>
        prisma.scrobbleConnection.findMany({ select }),
    user: (select) => prisma.user.findMany({ select }),
    userSettings: (select) => prisma.userSettings.findMany({ select }),
    systemSettings: (select) => prisma.systemSettings.findMany({ select }),
};

function isPrismaRecordNotFound(error: unknown): error is { code: string } {
    return Boolean(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "P2025",
    );
}

/**
 * @openapi
 * /api/admin/library-health:
 *   get:
 *     summary: List library health records
 *     tags: [Admin]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Library health records returned successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [records, total, removedPendingPurgeCount, trackRemovalRetentionDays]
 *               properties:
 *                 records:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id:
 *                         type: string
 *                       trackId:
 *                         type: string
 *                       status:
 *                         type: string
 *                         enum: [MISSING_FROM_DISK, UNREADABLE_METADATA]
 *                       filePath:
 *                         type: string
 *                       detail:
 *                         type: string
 *                         nullable: true
 *                       detectedAt:
 *                         type: string
 *                         format: date-time
 *                       updatedAt:
 *                         type: string
 *                         format: date-time
 *                       track:
 *                         type: object
 *                         properties:
 *                           id:
 *                             type: string
 *                           title:
 *                             type: string
 *                           removedAt:
 *                             type: string
 *                             format: date-time
 *                             nullable: true
 *                 total:
 *                   type: integer
 *                   minimum: 0
 *                 removedPendingPurgeCount:
 *                   type: integer
 *                   minimum: 0
 *                 trackRemovalRetentionDays:
 *                   type: integer
 *                   minimum: 0
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.get("/library-health", async (_req, res) => {
    try {
        const [records, total] = await Promise.all([
            prisma.libraryHealthRecord.findMany({
                include: {
                    track: {
                        select: {
                            id: true,
                            title: true,
                            removedAt: true,
                            album: {
                                select: {
                                    title: true,
                                    artist: {
                                        select: {
                                            name: true,
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                orderBy: {
                    updatedAt: "desc",
                },
            }),
            prisma.libraryHealthRecord.count(),
        ]);

        const removedPendingPurgeCount = records.filter(
            (record) =>
                record.status === "MISSING_FROM_DISK" &&
                record.track.removedAt !== null,
        ).length;

        res.json({
            records,
            total,
            removedPendingPurgeCount,
            trackRemovalRetentionDays: config.workers.trackRemovalRetentionDays,
        });
    } catch (error) {
        logger.error("Get library health error:", error);
        res.status(500).json({
            error: "Failed to load library health records",
        });
    }
});

/**
 * @openapi
 * /api/admin/library-health/purge-removed:
 *   post:
 *     summary: Immediately purge all soft-removed local tracks
 *     tags: [Admin]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Purge sweep enqueue result
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [enqueued, matched]
 *               properties:
 *                 enqueued:
 *                   type: boolean
 *                 matched:
 *                   type: integer
 *                   minimum: 0
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Purge sweep could not be enqueued
 */
router.post("/library-health/purge-removed", handlePurgeRemovedTracksNow);

/**
 * @openapi
 * /api/admin/library-health/purge-status:
 *   get:
 *     summary: Report progress of the removed-track purge
 *     tags: [Admin]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Purge progress snapshot
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               required: [remaining, purging]
 *               properties:
 *                 remaining:
 *                   type: integer
 *                   minimum: 0
 *                 purging:
 *                   type: boolean
 *                 lastFailure:
 *                   type: string
 *                   nullable: true
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 *       500:
 *         description: Purge status could not be read
 */
router.get("/library-health/purge-status", handlePurgeRemovedStatus);

/**
 * @openapi
 * /api/admin/library-health/{recordId}:
 *   delete:
 *     summary: Dismiss a library health record
 *     tags: [Admin]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: recordId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Record dismissed successfully
 *       404:
 *         description: Library health record not found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.delete("/library-health/:recordId", async (req, res) => {
    try {
        await prisma.libraryHealthRecord.delete({
            where: {
                id: req.params.recordId,
            },
        });

        res.json({ success: true });
    } catch (error) {
        if (isPrismaRecordNotFound(error)) {
            return res
                .status(404)
                .json({ error: "Library health record not found" });
        }

        logger.error("Dismiss library health record error:", error);
        res.status(500).json({
            error: "Failed to dismiss library health record",
        });
    }
});

/**
 * @openapi
 * /api/admin/secrets-status:
 *   get:
 *     summary: Report settings-cipher migration progress (legacy v1 vs authenticated v2)
 *     tags: [Admin]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Counts of encrypted settings values still on the legacy cipher vs migrated to v2
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Not an admin
 */
// GET /admin/secrets-status - how many encrypted settings columns are still on
// the legacy v1 (AES-256-CBC) cipher vs migrated to authenticated v2 GCM. Lets
// an operator know when the v1→v2 backfill is complete (legacy === 0) and it's
// safe to drop the legacy read path. Returns only counts — never secret values.
router.get("/secrets-status", async (_req, res) => {
    try {
        const byModel: Record<
            string,
            { total: number; v2: number; legacy: number }
        > = {};
        let total = 0;
        let v2 = 0;
        let legacy = 0;

        for (const [modelName, columns] of Object.entries(
            ENCRYPTED_SETTINGS_COLUMNS,
        )) {
            const select: Record<string, boolean> = {};
            for (const column of columns) select[column] = true;

            const rows =
                await ENCRYPTED_MODEL_QUERIERS[modelName as EncryptedModelName](
                    select,
                );

            let modelV2 = 0;
            let modelLegacy = 0;
            for (const row of rows) {
                for (const column of columns) {
                    const value = row[column];
                    if (typeof value !== "string" || value.length === 0) {
                        continue;
                    }
                    if (isV2Envelope(value)) modelV2 += 1;
                    else modelLegacy += 1;
                }
            }

            byModel[modelName] = {
                total: modelV2 + modelLegacy,
                v2: modelV2,
                legacy: modelLegacy,
            };
            total += modelV2 + modelLegacy;
            v2 += modelV2;
            legacy += modelLegacy;
        }

        // API keys at rest: hashed (hmac:<hex>) vs legacy plaintext rows.
        const apiKeyRows = await prisma.apiKey.findMany({
            select: { key: true },
        });
        let apiKeysHashed = 0;
        let apiKeysPlaintext = 0;
        for (const row of apiKeyRows) {
            if (isHashedApiKey(row.key)) apiKeysHashed += 1;
            else apiKeysPlaintext += 1;
        }

        res.json({
            settingsCipher: {
                total,
                v2,
                legacy,
                migrationComplete: legacy === 0,
                byModel,
            },
            apiKeys: {
                total: apiKeysHashed + apiKeysPlaintext,
                hashed: apiKeysHashed,
                plaintext: apiKeysPlaintext,
                migrationComplete: apiKeysPlaintext === 0,
                // Fingerprint of the pepper VALUE (not the value itself) —
                // compare with the hash-existing-api-keys backfill log to
                // catch a script-env vs app-env mismatch before --apply.
                pepperFingerprint: getPepperFingerprint(),
            },
        });
    } catch (error) {
        logger.error("Secrets status error:", error);
        res.status(500).json({ error: "Failed to compute secrets status" });
    }
});

export default router;
