import { Router } from "express";
import { logger } from "../utils/logger";
import {
    requireAuthOrToken,
    requireInteractiveSession,
} from "../middleware/auth";
import { prisma } from "../utils/db";
import { hashApiKey } from "../utils/apiKeyHash";
import crypto from "crypto";

const router = Router();

// Generate a random 6-character alphanumeric code using crypto.randomInt()
function generateLinkCode(): string {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // Exclude similar looking chars
    let code = "";
    for (let i = 0; i < 6; i++) {
        code += chars.charAt(crypto.randomInt(0, chars.length));
    }
    return code;
}

// Generate API key
function generateApiKey(): string {
    return crypto.randomBytes(32).toString("hex");
}

/**
 * @openapi
 * /api/device-link/generate:
 *   post:
 *     summary: Generate a new device link code
 *     tags: [Device Link]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Generated link code with expiry information
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Interactive session authentication required
 */
// POST /device-link/generate - Generate a new device link code (requires interactive auth)
router.post(
    "/generate",
    requireAuthOrToken,
    requireInteractiveSession,
    async (req, res) => {
        try {
            const userId = req.user!.id;

            // Delete any existing unused codes for this user
            await prisma.deviceLinkCode.deleteMany({
                where: {
                    userId,
                    usedAt: null,
                },
            });

            // Generate a unique code
            let code: string;
            let attempts = 0;
            do {
                code = generateLinkCode();
                attempts++;
                if (attempts > 10) {
                    return res
                        .status(500)
                        .json({ error: "Failed to generate unique code" });
                }
            } while (
                await prisma.deviceLinkCode.findUnique({
                    where: { code },
                })
            );

            // Create the code with 5-minute expiry
            const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
            const linkCode = await prisma.deviceLinkCode.create({
                data: {
                    code,
                    userId,
                    expiresAt,
                },
            });

            res.json({
                code: linkCode.code,
                expiresAt: linkCode.expiresAt,
                expiresIn: 300, // 5 minutes in seconds
            });
        } catch (error) {
            logger.error("Generate device link code error:", error);
            res.status(500).json({
                error: "Failed to generate device link code",
            });
        }
    },
);

/**
 * @openapi
 * /api/device-link/verify:
 *   post:
 *     summary: Verify a device link code and receive an API key
 *     tags: [Device Link]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - code
 *             properties:
 *               code:
 *                 type: string
 *                 description: 6-character device link code
 *               deviceName:
 *                 type: string
 *                 description: Name for the linked device
 *     responses:
 *       200:
 *         description: API key issued for the device
 *       400:
 *         description: Code already used or expired
 *       404:
 *         description: Invalid code
 */
// Thrown inside the verify transaction when the link code is claimed by a
// concurrent request between the findUnique fast-path and the atomic claim, so
// the whole transaction rolls back (no API key is minted) and the handler can
// return a clean 400.
class DeviceCodeAlreadyClaimedError extends Error {}

// POST /device-link/verify - Verify a code and get API key (no auth required)
router.post("/verify", async (req, res) => {
    try {
        const { code, deviceName } = req.body;

        if (!code || typeof code !== "string") {
            return res.status(400).json({ error: "Code is required" });
        }

        // Find the code
        const linkCode = await prisma.deviceLinkCode.findUnique({
            where: { code: code.toUpperCase() },
            include: { user: true },
        });

        if (!linkCode) {
            return res.status(404).json({ error: "Invalid code" });
        }

        if (linkCode.usedAt) {
            return res.status(400).json({ error: "Code already used" });
        }

        if (new Date() > linkCode.expiresAt) {
            return res.status(400).json({ error: "Code expired" });
        }

        // Generate the API key value up front; it is the credential returned to
        // the device, so it is only persisted if the atomic claim below wins.
        const apiKey = generateApiKey();

        // Claim the code and mint the key atomically. The unauthenticated verify
        // endpoint previously checked usedAt (above), created the key, then
        // separately marked the code used — with no transaction, two concurrent
        // verifies of the same code both passed the check and both minted a
        // full-privilege key (TOCTOU). The conditional updateMany (usedAt: null)
        // lets exactly one request win; if it claims nothing the transaction is
        // rolled back so no key is created. Mirrors the invite-code fix (F26).
        await prisma.$transaction(async (tx) => {
            const claimed = await tx.deviceLinkCode.updateMany({
                where: { id: linkCode.id, usedAt: null },
                data: {
                    usedAt: new Date(),
                    deviceName: deviceName || "Mobile Device",
                },
            });
            if (claimed.count !== 1) {
                throw new DeviceCodeAlreadyClaimedError();
            }

            const createdApiKey = await tx.apiKey.create({
                data: {
                    userId: linkCode.userId,
                    // Persist only the hash; the raw `apiKey` is returned to the
                    // device below and is never stored.
                    key: hashApiKey(apiKey),
                    name: deviceName || "Mobile Device",
                },
            });

            // Link the freshly created key back onto the claimed code.
            await tx.deviceLinkCode.update({
                where: { id: linkCode.id },
                data: { apiKeyId: createdApiKey.id },
            });
        });

        res.json({
            success: true,
            apiKey,
            userId: linkCode.userId,
            username: linkCode.user.username,
        });
    } catch (error) {
        if (error instanceof DeviceCodeAlreadyClaimedError) {
            return res.status(400).json({ error: "Code already used" });
        }
        logger.error("Verify device link code error:", error);
        res.status(500).json({ error: "Failed to verify device link code" });
    }
});

/**
 * @openapi
 * /api/device-link/status/{code}:
 *   get:
 *     summary: Poll for device link code usage status
 *     tags: [Device Link]
 *     security:
 *       - bearerAuth: []
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: code
 *         required: true
 *         schema:
 *           type: string
 *         description: 6-character device link code
 *     responses:
 *       200:
 *         description: "Code status (pending, used, or expired)"
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Invalid code
 */
// GET /device-link/status/:code - Poll for an owned code
router.get<{ code: string }>(
    "/status/:code",
    requireAuthOrToken,
    async (req, res) => {
        try {
            const { code } = req.params;

            const linkCode = await prisma.deviceLinkCode.findUnique({
                where: { code: code.toUpperCase(), userId: req.user!.id },
            });

            if (!linkCode) {
                return res.status(404).json({ error: "Invalid code" });
            }

            if (new Date() > linkCode.expiresAt && !linkCode.usedAt) {
                return res.json({
                    status: "expired",
                    expiresAt: linkCode.expiresAt,
                });
            }

            if (linkCode.usedAt) {
                return res.json({
                    status: "used",
                    usedAt: linkCode.usedAt,
                    deviceName: linkCode.deviceName,
                });
            }

            res.json({
                status: "pending",
                expiresAt: linkCode.expiresAt,
            });
        } catch (error) {
            logger.error("Check device link status error:", error);
            res.status(500).json({ error: "Failed to check status" });
        }
    },
);

/**
 * @openapi
 * /api/device-link/devices:
 *   get:
 *     summary: List all linked devices for the current user
 *     tags: [Device Link]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: List of linked devices with API key metadata
 *       401:
 *         description: Not authenticated
 */
// GET /device-link/devices - List linked devices (requires auth)
router.get("/devices", requireAuthOrToken, async (req, res) => {
    try {
        const userId = req.user!.id;

        const apiKeys = await prisma.apiKey.findMany({
            where: { userId },
            orderBy: { lastUsed: "desc" },
            select: {
                id: true,
                name: true,
                lastUsed: true,
                createdAt: true,
            },
        });

        res.json(apiKeys);
    } catch (error) {
        logger.error("Get devices error:", error);
        res.status(500).json({ error: "Failed to get devices" });
    }
});

/**
 * @openapi
 * /api/device-link/devices/{id}:
 *   delete:
 *     summary: Revoke a linked device
 *     tags: [Device Link]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: API key ID of the device to revoke
 *     responses:
 *       200:
 *         description: Device revoked successfully
 *       404:
 *         description: Device not found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Interactive session authentication required
 */
// DELETE /device-link/devices/:id - Revoke a device (requires interactive auth)
router.delete<{ id: string }>(
    "/devices/:id",
    requireAuthOrToken,
    requireInteractiveSession,
    async (req, res) => {
        try {
            const userId = req.user!.id;
            const { id } = req.params;

            const apiKey = await prisma.apiKey.findFirst({
                where: { id, userId },
            });

            if (!apiKey) {
                return res.status(404).json({ error: "Device not found" });
            }

            await prisma.apiKey.delete({
                where: { id },
            });

            res.json({ success: true });
        } catch (error) {
            logger.error("Revoke device error:", error);
            res.status(500).json({ error: "Failed to revoke device" });
        }
    },
);

export default router;
