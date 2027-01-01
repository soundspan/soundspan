import { Router } from "express";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import bcrypt from "bcrypt";
import { z } from "zod";
import axios from "axios";
import { encryptField } from "../utils/systemSettings";
import {
    generateToken,
    requireAuth,
    requireAdmin,
    verifyAccessToken,
} from "../middleware/auth";
import { isRestoreLockHeld } from "../services/backup/restoreLock";
import {
    hasActiveRestoreUploadForRegistration,
    sweepRestoreStaging,
} from "../services/backup/restoreUploads";
import { setUpLidarrWebhook } from "../services/lidarr/lidarrWebhookSetup";
import { NEW_LISTENER_TASTE_PROFILE } from "../services/listenerTaste/tastePolicy";
import { sendRouteError } from "../utils/routeErrorResponse";

const router = Router();

// Validation schemas
const registerSchema = z.object({
    username: z.string().min(3).max(50),
    password: z.string().min(6),
});

const lidarrConfigSchema = z.object({
    url: z.string().url().optional().or(z.literal("")),
    apiKey: z.string().optional().or(z.literal("")),
    enabled: z.boolean(),
});

const audiobookshelfConfigSchema = z.object({
    url: z.string().url().optional().or(z.literal("")),
    apiKey: z.string().optional().or(z.literal("")),
    enabled: z.boolean(),
});

const soulseekConfigSchema = z.object({
    username: z.string().optional().or(z.literal("")),
    password: z.string().optional().or(z.literal("")),
    enabled: z.boolean(),
});

const enrichmentConfigSchema = z.object({
    enabled: z.boolean(),
});

/**
 * @openapi
 * /api/onboarding/register:
 *   post:
 *     summary: Create the initial admin account during first-time setup
 *     tags: [Onboarding]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - username
 *               - password
 *             properties:
 *               username:
 *                 type: string
 *                 minLength: 3
 *                 maxLength: 50
 *               password:
 *                 type: string
 *                 format: password
 *                 minLength: 6
 *     responses:
 *       200:
 *         description: Account created, returns JWT token
 *       400:
 *         description: Invalid request or username already taken
 *       403:
 *         description: Registration is closed (users already exist)
 */
router.post("/register", async (req, res) => {
    try {
        if (await isRestoreLockHeld()) {
            return sendRouteError(res, 409, "A restore is in progress", {
                code: "RESTORE_IN_PROGRESS",
            });
        }
        if (await hasActiveRestoreUploadForRegistration()) {
            return sendRouteError(res, 409, "A restore is in progress", {
                code: "RESTORE_IN_PROGRESS",
            });
        }
        logger.debug(
            "[ONBOARDING] Register attempt for user:",
            req.body?.username,
        );
        const { username, password } = registerSchema.parse(req.body);

        // Check if any user exists (first user becomes admin)
        const userCount = await prisma.user.count();
        const isFirstUser = userCount === 0;

        // SECURITY: After initial setup, only admins can create new accounts.
        // Unauthenticated registration is only allowed when no users exist.
        if (!isFirstUser) {
            return res.status(403).json({ error: "Registration is closed" });
        }

        // Check if username is taken
        const existing = await prisma.user.findUnique({
            where: { username },
        });

        if (existing) {
            logger.debug("[ONBOARDING] Username already taken:", username);
            return res.status(400).json({ error: "Username already taken" });
        }

        // Create user
        const passwordHash = await bcrypt.hash(password, 10);
        const user = await prisma.user.create({
            data: {
                username,
                passwordHash,
                role: isFirstUser ? "admin" : "user",
                onboardingComplete: false,
                tasteProfile: NEW_LISTENER_TASTE_PROFILE,
            },
        });

        // Create default user settings with optimal defaults
        await prisma.userSettings.create({
            data: {
                userId: user.id,
                playbackQuality: "original",
                wifiOnly: false,
                offlineEnabled: false,
                maxCacheSizeMb: 10240, // 10GB
            },
        });
        await sweepRestoreStaging().catch((error) => {
            logger.warn(
                "Could not sweep restore staging after registration",
                error,
            );
        });

        // Generate JWT token (same as login)
        const token = generateToken({
            id: user.id,
            username: user.username,
            role: user.role,
            tokenVersion: user.tokenVersion,
        });

        logger.debug("[ONBOARDING] User created successfully:", user.username);
        res.json({
            token,
            user: {
                id: user.id,
                username: user.username,
                role: user.role,
                onboardingComplete: false,
            },
        });
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            logger.error("[ONBOARDING] Validation error:", err.issues);
            return res
                .status(400)
                .json({ error: "Invalid request", details: err.issues });
        }
        logger.error("Registration error:", err);
        res.status(500).json({ error: "Failed to create account" });
    }
});

/**
 * @openapi
 * /api/onboarding/lidarr:
 *   post:
 *     summary: Configure Lidarr integration during onboarding
 *     tags: [Onboarding]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - enabled
 *             properties:
 *               url:
 *                 type: string
 *                 format: uri
 *               apiKey:
 *                 type: string
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Lidarr configuration saved
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post("/lidarr", requireAuth, requireAdmin, async (req, res) => {
    try {
        const config = lidarrConfigSchema.parse(req.body);

        // If not enabled, just save as disabled
        if (!config.enabled) {
            const settings = await prisma.systemSettings.findFirst();
            if (settings) {
                await prisma.systemSettings.update({
                    where: { id: settings.id },
                    data: { lidarrEnabled: false },
                });
            }
            return res.json({ success: true, tested: false });
        }

        // Test connection if enabled (non-blocking - save anyway)
        let connectionTested = false;
        if (config.url && config.apiKey) {
            try {
                const response = await axios.get(
                    `${config.url}/api/v1/system/status`,
                    {
                        headers: { "X-Api-Key": config.apiKey },
                        timeout: 5000,
                    },
                );

                if (response.status === 200) {
                    connectionTested = true;
                    logger.debug("Lidarr connection test successful");
                }
            } catch (error: any) {
                logger.warn(
                    "  Lidarr connection test failed (saved anyway):",
                    error.message,
                );
                // Don't block - just log the warning
            }
        }

        // Save to system settings (even if connection test failed)
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: {
                id: "default",
                lidarrEnabled: config.enabled,
                lidarrUrl: config.url || null,
                lidarrApiKey: encryptField(config.apiKey),
            },
            update: {
                lidarrEnabled: config.enabled,
                lidarrUrl: config.url || null,
                lidarrApiKey: encryptField(config.apiKey),
            },
        });

        if (connectionTested) await setUpLidarrWebhook();

        res.json({
            success: true,
            tested: connectionTested,
            warning: connectionTested
                ? null
                : "Connection test failed but settings saved. You can test again in Settings.",
        });
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: err.issues });
        }
        logger.error("Lidarr config error:", err);
        res.status(500).json({ error: "Failed to save configuration" });
    }
});

/**
 * @openapi
 * /api/onboarding/audiobookshelf:
 *   post:
 *     summary: Configure Audiobookshelf integration during onboarding
 *     tags: [Onboarding]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - enabled
 *             properties:
 *               url:
 *                 type: string
 *                 format: uri
 *               apiKey:
 *                 type: string
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Audiobookshelf configuration saved
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post("/audiobookshelf", requireAuth, requireAdmin, async (req, res) => {
    try {
        const config = audiobookshelfConfigSchema.parse(req.body);

        // If not enabled, just save as disabled
        if (!config.enabled) {
            const settings = await prisma.systemSettings.findFirst();
            if (settings) {
                await prisma.systemSettings.update({
                    where: { id: settings.id },
                    data: { audiobookshelfEnabled: false },
                });
            }
            return res.json({ success: true, tested: false });
        }

        // Test connection if enabled (non-blocking - save anyway)
        let connectionTested = false;
        if (config.url && config.apiKey) {
            try {
                const response = await axios.get(`${config.url}/api/me`, {
                    headers: { Authorization: `Bearer ${config.apiKey}` },
                    timeout: 5000,
                });

                if (response.status === 200) {
                    connectionTested = true;
                    logger.debug("Audiobookshelf connection test successful");
                }
            } catch (error: any) {
                logger.warn(
                    "  Audiobookshelf connection test failed (saved anyway):",
                    error.message,
                );
                // Don't block - just log the warning
            }
        }

        // Save to system settings (even if connection test failed)
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: {
                id: "default",
                audiobookshelfEnabled: config.enabled,
                audiobookshelfUrl: config.url || null,
                audiobookshelfApiKey: encryptField(config.apiKey),
            },
            update: {
                audiobookshelfEnabled: config.enabled,
                audiobookshelfUrl: config.url || null,
                audiobookshelfApiKey: encryptField(config.apiKey),
                // The new key can belong to another person.
                audiobookshelfProgressUserId: null,
            },
        });

        res.json({
            success: true,
            tested: connectionTested,
            warning: connectionTested
                ? null
                : "Connection test failed but settings saved. You can test again in Settings.",
        });
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: err.issues });
        }
        logger.error("Audiobookshelf config error:", err);
        res.status(500).json({ error: "Failed to save configuration" });
    }
});

/**
 * @openapi
 * /api/onboarding/soulseek:
 *   post:
 *     summary: Configure Soulseek integration during onboarding
 *     tags: [Onboarding]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - enabled
 *             properties:
 *               username:
 *                 type: string
 *               password:
 *                 type: string
 *                 format: password
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Soulseek configuration saved
 *       400:
 *         description: Invalid request or missing credentials
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post("/soulseek", requireAuth, requireAdmin, async (req, res) => {
    try {
        const config = soulseekConfigSchema.parse(req.body);

        // If not enabled, clear credentials
        if (!config.enabled) {
            await prisma.systemSettings.upsert({
                where: { id: "default" },
                create: {
                    id: "default",
                    soulseekUsername: null,
                    soulseekPassword: null,
                },
                update: {
                    soulseekUsername: null,
                    soulseekPassword: null,
                },
            });
            return res.json({ success: true, tested: false });
        }

        // If enabled, require credentials
        if (!config.username || !config.password) {
            return res.status(400).json({
                error: "Soulseek username and password are required",
            });
        }

        // Save to system settings
        await prisma.systemSettings.upsert({
            where: { id: "default" },
            create: {
                id: "default",
                soulseekUsername: config.username,
                soulseekPassword: encryptField(config.password),
            },
            update: {
                soulseekUsername: config.username,
                soulseekPassword: encryptField(config.password),
            },
        });

        res.json({ success: true, tested: true });
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: err.issues });
        }
        logger.error("Soulseek config error:", err);
        res.status(500).json({ error: "Failed to save configuration" });
    }
});

/**
 * @openapi
 * /api/onboarding/enrichment:
 *   post:
 *     summary: Configure metadata enrichment during onboarding
 *     tags: [Onboarding]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - enabled
 *             properties:
 *               enabled:
 *                 type: boolean
 *     responses:
 *       200:
 *         description: Enrichment configuration saved
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Admin access required
 */
router.post("/enrichment", requireAuth, requireAdmin, async (req, res) => {
    try {
        const config = enrichmentConfigSchema.parse(req.body);

        // Update user settings
        await prisma.user.update({
            where: { id: req.user!.id },
            data: {
                enrichmentSettings: {
                    enabled: config.enabled,
                    lastRun: null,
                },
            },
        });

        res.json({ success: true });
    } catch (err: any) {
        if (err instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: err.issues });
        }
        logger.error("Enrichment config error:", err);
        res.status(500).json({ error: "Failed to save configuration" });
    }
});

/**
 * @openapi
 * /api/onboarding/complete:
 *   post:
 *     summary: Mark onboarding as complete for the current user
 *     tags: [Onboarding]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Onboarding marked as complete
 *       401:
 *         description: Not authenticated
 */
router.post("/complete", requireAuth, async (req, res) => {
    try {
        await prisma.user.update({
            where: { id: req.user!.id },
            data: { onboardingComplete: true },
        });

        logger.debug("[ONBOARDING] User completed onboarding:", req.user!.id);
        res.json({ success: true });
    } catch (err: any) {
        logger.error("Onboarding complete error:", err);
        res.status(500).json({ error: "Failed to complete onboarding" });
    }
});

/**
 * @openapi
 * /api/onboarding/status:
 *   get:
 *     summary: Check if the system needs onboarding or if a user has completed it
 *     tags: [Onboarding]
 *     responses:
 *       200:
 *         description: Onboarding status
 */
router.get("/status", async (req, res) => {
    try {
        // Check if any users exist in the system
        const userCount = await prisma.user.count();
        const hasAccount = userCount > 0;

        // Check for JWT token in Authorization header
        const authHeader = req.headers.authorization;
        const token = authHeader?.startsWith("Bearer ")
            ? authHeader.substring(7)
            : null;

        // If no token, return whether any users exist
        if (!token) {
            return res.json({
                needsOnboarding: !hasAccount,
                hasAccount,
            });
        }

        // Try to verify token and check onboarding status
        try {
            // Shared accessor pins HS256 and rejects refresh/non-access tokens.
            const decoded = verifyAccessToken(token);

            const user = await prisma.user.findUnique({
                where: { id: decoded.userId },
                select: { onboardingComplete: true },
            });

            res.json({
                needsOnboarding: !user?.onboardingComplete,
                hasAccount: true,
            });
        } catch {
            // Invalid token - return basic status
            res.json({
                needsOnboarding: !hasAccount,
                hasAccount,
            });
        }
    } catch (err: any) {
        logger.error("Onboarding status error:", err);
        res.status(500).json({ error: "Failed to check status" });
    }
});

export default router;
