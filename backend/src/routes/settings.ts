import { Router } from "express";
import multer from "multer";
import sharp from "sharp";
import { logger } from "../utils/logger";
import { requireAuth, requireAdmin } from "../middleware/auth";
import { asyncHandler } from "../middleware/asyncHandler";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { prisma, type Prisma } from "../utils/db";
import { z } from "zod";
import { hasErrorCode } from "../utils/prismaErrors";
import { staleJobCleanupService } from "../services/staleJobCleanup";
import { tidalStreamingService } from "../services/tidalStreaming";

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB max (matches frontend limit)
});

const router = Router();
const log = logger.child("Settings");

router.use(requireAuth);

const displayNamePattern = /^[A-Za-z0-9 .-]+$/;
const displayNameValidationMessage =
    "Display name may only contain letters, numbers, spaces, periods, and hyphens";

const displayNameSchema = z
    .string()
    .trim()
    .max(80)
    .refine((value) => value.length === 0 || displayNamePattern.test(value), {
        message: displayNameValidationMessage,
    });

const settingsSchema = z.object({
    playbackQuality: z.enum(["original", "high", "medium", "low"]).optional(),
    loudnessMode: z.enum(["off", "track", "album", "auto"]).optional(),
    shareOnlinePresence: z.boolean().optional(),
    shareListeningStatus: z.boolean().optional(),
    wifiOnly: z.boolean().optional(),
    offlineEnabled: z.boolean().optional(),
    maxCacheSizeMb: z.number().int().min(0).optional(),
    // YouTube Music (per-user)
    showYtMusicExplore: z.boolean().optional(),
    showTidalExplore: z.boolean().optional(),
    ytMusicQuality: z.enum(["LOW", "MEDIUM", "HIGH", "LOSSLESS"]).optional(),
    tidalStreamingQuality: z
        .enum(["LOW", "HIGH", "LOSSLESS", "HI_RES_LOSSLESS"])
        .optional(),
    displayName: displayNameSchema.nullable().optional(),
});

// Explicitly select public settings on every read and write. A new column
// stays private unless the response contract also includes it.
const preferenceSelect = {
    userId: true,
    playbackQuality: true,
    loudnessMode: true,
    shareOnlinePresence: true,
    shareListeningStatus: true,
    wifiOnly: true,
    offlineEnabled: true,
    maxCacheSizeMb: true,
    showYtMusicExplore: true,
    showTidalExplore: true,
    ytMusicQuality: true,
    tidalStreamingQuality: true,
} satisfies Prisma.UserSettingsSelect;

const preferenceRow = settingsSchema.omit({ displayName: true }).extend({
    userId: z.string().min(1),
});

function listenerPreferences(row: unknown, userId: string) {
    const result = preferenceRow.safeParse(row);
    if (!result.success || result.data.userId !== userId)
        throw new Error("Invalid listener preferences");
    return result.data;
}

function findPreferences(userId: string) {
    return prisma.userSettings.findUnique({
        where: { userId },
        select: preferenceSelect,
    });
}
async function createPreferences(userId: string) {
    try {
        return await prisma.userSettings.create({
            data: {
                userId,
                playbackQuality: "medium",
                shareOnlinePresence: false,
                shareListeningStatus: false,
                wifiOnly: false,
                offlineEnabled: false,
                maxCacheSizeMb: 5120,
                showYtMusicExplore: true,
                showTidalExplore: true,
            },
            select: preferenceSelect,
        });
    } catch (error) {
        // The listener ID is the only unique key. Never overwrite another first visit.
        if (!hasErrorCode(error, "P2002")) throw error;
        return findPreferences(userId);
    }
}

async function savedProfile(
    tx: Prisma.TransactionClient,
    userId: string,
    displayName: string | null | undefined,
) {
    const profile = {
        where: { id: userId },
        select: { displayName: true },
    } as const;
    if (displayName === undefined) return tx.user.findUnique(profile);
    return tx.user.update({
        ...profile,
        data: { displayName: displayName || null },
    });
}

async function savePreferences(
    userId: string,
    data: z.infer<typeof settingsSchema>,
) {
    const { displayName, ...preferences } = data;
    const saved = await prisma.$transaction(async (tx) => {
        const row = await tx.userSettings.upsert({
            where: { userId },
            create: { userId, ...preferences },
            update: preferences,
            select: preferenceSelect,
        });
        // Confirm the response inside the transaction. A rejected setting
        // must not silently change another preference such as social sharing.
        const confirmed = listenerPreferences(row, userId);
        const profile = await savedProfile(tx, userId, displayName);
        return { ...confirmed, displayName: profile?.displayName ?? null };
    });
    // Playback quality selects the TIDAL tier while an admin shares the account.
    if (
        preferences.tidalStreamingQuality !== undefined ||
        preferences.playbackQuality !== undefined
    )
        tidalStreamingService.clearUserQualityCache(userId);
    return saved;
}

/**
 * @openapi
 * /api/settings:
 *   get:
 *     summary: Get the current user's settings
 *     tags: [User Settings]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Listener preferences, display name and profile picture status. Provider credentials are excluded.
 *       401:
 *         description: Not authenticated
 */
// GET /settings
router.get(
    "/",
    asyncHandler(async (req, res) => {
        res.setHeader("Cache-Control", "private, no-store");
        try {
            const userId = req.user!.id;
            const [existing, user, count] = await Promise.all([
                findPreferences(userId),
                prisma.user.findUnique({
                    where: { id: userId },
                    select: { displayName: true, profilePicture: false },
                }),
                prisma.user.count({
                    where: { id: userId, profilePicture: { not: null } },
                }),
            ]);
            const row = existing ?? (await createPreferences(userId));
            return res.json({
                ...listenerPreferences(row, userId),
                displayName: user?.displayName ?? null,
                hasProfilePicture: count > 0,
            });
        } catch {
            log.error("Get settings failed");
            return sendInternalRouteError(res, "Failed to get settings");
        }
    }),
);

/**
 * @openapi
 * /api/settings:
 *   post:
 *     summary: Update the current user's settings
 *     tags: [User Settings]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               playbackQuality:
 *                 type: string
 *                 enum: [original, high, medium, low]
 *               loudnessMode:
 *                 type: string
 *                 enum: [off, track, album, auto]
 *               shareOnlinePresence:
 *                 type: boolean
 *               shareListeningStatus:
 *                 type: boolean
 *               wifiOnly:
 *                 type: boolean
 *               offlineEnabled:
 *                 type: boolean
 *               maxCacheSizeMb:
 *                 type: integer
 *               showYtMusicExplore:
 *                 type: boolean
 *                 description: Show YouTube Music content on the Explore page
 *               showTidalExplore:
 *                 type: boolean
 *                 description: Show TIDAL content on the Explore page
 *               ytMusicQuality:
 *                 type: string
 *                 enum: [LOW, MEDIUM, HIGH, LOSSLESS]
 *               tidalStreamingQuality:
 *                 type: string
 *                 enum: [LOW, HIGH, LOSSLESS, HI_RES_LOSSLESS]
 *               displayName:
 *                 type: string
 *                 nullable: true
 *     responses:
 *       200:
 *         description: Saved listener preferences and display name. Provider credentials are excluded.
 *       400:
 *         description: Invalid settings
 *       401:
 *         description: Not authenticated
 */
// POST /settings
router.post(
    "/",
    asyncHandler(async (req, res) => {
        res.setHeader("Cache-Control", "private, no-store");
        const input = settingsSchema.safeParse(req.body);
        if (!input.success)
            return sendRouteError(res, 400, "Invalid settings", {
                details: input.error.issues,
            });
        try {
            return res.json(await savePreferences(req.user!.id, input.data));
        } catch {
            log.error("Update settings failed");
            return sendInternalRouteError(res, "Failed to update settings");
        }
    }),
);

/**
 * @openapi
 * /api/settings/cleanup-stale-jobs:
 *   post:
 *     summary: Clean up stale background jobs (admin only)
 *     tags: [User Settings]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Stale jobs cleaned up successfully
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
// POST /settings/cleanup-stale-jobs
router.post(
    "/cleanup-stale-jobs",
    requireAdmin,
    asyncHandler(async (req, res) => {
        try {
            const result = await staleJobCleanupService.cleanupAll();

            res.json({
                success: true,
                cleaned: {
                    discoveryBatches: result.discoveryBatches,
                    downloadJobs: result.downloadJobs,
                    spotifyImportJobs: result.spotifyImportJobs,
                    bullQueues: result.bullQueues,
                },
                totalCleaned: result.totalCleaned,
            });
        } catch {
            log.error("Stale job cleanup failed");
            return sendInternalRouteError(res, "Failed to cleanup stale jobs");
        }
    }),
);

/**
 * @openapi
 * /api/settings/profile-picture:
 *   post:
 *     summary: Upload or update the user's profile picture
 *     tags: [User Settings]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required:
 *               - file
 *             properties:
 *               file:
 *                 type: string
 *                 format: binary
 *                 description: Image file (JPEG, PNG, WebP, or GIF, max 5MB)
 *     responses:
 *       200:
 *         description: Profile picture uploaded successfully
 *       400:
 *         description: No file provided, file too large, or invalid file type
 *       401:
 *         description: Not authenticated
 */
// POST /settings/profile-picture
const ALLOWED_IMAGE_MIMES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
]);

router.post(
    "/profile-picture",
    (req, res, next) => {
        upload.single("file")(req, res, (err) => {
            if (
                err instanceof multer.MulterError &&
                err.code === "LIMIT_FILE_SIZE"
            )
                return sendRouteError(res, 400, "File too large. Maximum 5MB.");
            if (err) return sendRouteError(res, 400, "Upload failed");
            next();
        });
    },
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;
            const file = req.file;

            if (!file) {
                return sendRouteError(res, 400, "No file provided");
            }

            if (!ALLOWED_IMAGE_MIMES.has(file.mimetype)) {
                return sendRouteError(
                    res,
                    400,
                    "Invalid file type. Allowed: JPEG, PNG, WebP, GIF",
                );
            }

            const buffer = await sharp(file.buffer)
                .resize(512, 512, { fit: "cover" })
                .rotate() // auto-rotate based on EXIF
                .jpeg({ quality: 85 })
                .toBuffer();

            await prisma.user.update({
                where: { id: userId },
                select: { id: true },
                data: { profilePicture: new Uint8Array(buffer) },
            });

            return res.json({ success: true });
        } catch {
            log.error("Profile picture upload failed");
            return sendInternalRouteError(
                res,
                "Failed to upload profile picture",
            );
        }
    }),
);

/**
 * @openapi
 * /api/settings/profile-picture:
 *   delete:
 *     summary: Delete the user's profile picture
 *     tags: [User Settings]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Profile picture deleted successfully
 *       401:
 *         description: Not authenticated
 */
// DELETE /settings/profile-picture
router.delete(
    "/profile-picture",
    asyncHandler(async (req, res) => {
        try {
            const userId = req.user!.id;

            await prisma.user.update({
                where: { id: userId },
                select: { id: true },
                data: { profilePicture: null },
            });

            return res.json({ success: true });
        } catch {
            log.error("Profile picture delete failed");
            return sendInternalRouteError(
                res,
                "Failed to delete profile picture",
            );
        }
    }),
);

export default router;
