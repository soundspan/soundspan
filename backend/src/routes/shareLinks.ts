import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Archiver, ArchiverError } from "archiver";
import { Router, type Response } from "express";
import { z } from "zod";
import { config } from "../config";
import { requireAuth } from "../middleware/auth";
import { AudioStreamingService } from "../services/audioStreaming";
import { fetchExternalImage } from "../services/imageProxy";
import { prisma } from "../utils/db";
import { logger } from "../utils/logger";
import { safeResolvePath } from "../utils/safeResolvePath";
import {
    sendInternalRouteError,
    sendRouteError,
} from "../utils/routeErrorResponse";
import { sendFileFromRoot } from "../utils/sendFileFromRoot";
import {
    LOCAL_TRACK_WHERE,
    TRACK_VISIBLE_WHERE,
} from "../utils/librarySorting";

const router = Router();
const shareLog = logger.child("ShareLinks");
const zipLogger = logger.child("ShareLinks.ZipArchive");
const SHARE_SESSION_WINDOW_MS = 60 * 60 * 1000;

const playlistItemInclude = {
    track: {
        include: {
            album: {
                include: {
                    artist: {
                        select: {
                            id: true,
                            name: true,
                            mbid: true,
                        },
                    },
                },
            },
        },
    },
} as const;

const shareResourceTypeSchema = z.enum(["playlist", "album", "track"]);

const createShareLinkSchema = z.object({
    resourceType: shareResourceTypeSchema,
    resourceId: z.string().trim().min(1),
    expiresAt: z.string().datetime().optional(),
    maxPlays: z.number().int().positive().optional(),
});

const shareLinkIdSchema = z.object({
    id: z.string().trim().min(1),
});

const shareTokenSchema = z.object({
    token: z.string().trim().min(1),
});

type AllowedImageMime = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const GIF_SIGNATURE = Buffer.from("GIF8", "ascii");
const RIFF_SIGNATURE = Buffer.from("RIFF", "ascii");
const WEBP_SIGNATURE = Buffer.from("WEBP", "ascii");

/** Detect an allowlisted image MIME type from file-signature bytes. */
export function detectImageMime(buffer: Buffer): AllowedImageMime | null {
    if (buffer.subarray(0, 3).equals(JPEG_SIGNATURE)) return "image/jpeg";
    if (buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
    if (buffer.subarray(0, 4).equals(GIF_SIGNATURE)) return "image/gif";
    if (
        buffer.subarray(0, 4).equals(RIFF_SIGNATURE) &&
        buffer.subarray(8, 12).equals(WEBP_SIGNATURE)
    ) {
        return "image/webp";
    }
    return null;
}

function isExpired(expiresAt: Date | null): boolean {
    if (!expiresAt) return false;
    return expiresAt.getTime() <= Date.now();
}

function isActiveSession(lastStreamedAt: Date | null, now: Date): boolean {
    if (!lastStreamedAt) return false;
    return lastStreamedAt.getTime() >= now.getTime() - SHARE_SESSION_WINDOW_MS;
}

async function validateShareLink(token: string) {
    const shareLink = await prisma.shareLink.findUnique({ where: { token } });
    if (!shareLink) return null;
    if (shareLink.revoked) return null;
    if (isExpired(shareLink.expiresAt)) return null;
    if (
        shareLink.maxPlays !== null &&
        shareLink.playCount >= shareLink.maxPlays &&
        !isActiveSession(shareLink.lastStreamedAt, new Date())
    )
        return null;
    return shareLink;
}

async function consumeShareSession(shareLink: {
    id: string;
    maxPlays: number | null;
    lastStreamedAt: Date | null;
}): Promise<boolean> {
    const now = new Date();
    const windowStart = new Date(now.getTime() - SHARE_SESSION_WINDOW_MS);
    const activeSession = isActiveSession(shareLink.lastStreamedAt, now);
    const sessionCondition = activeSession
        ? { lastStreamedAt: { gte: windowStart } }
        : {
              OR: [
                  { lastStreamedAt: null },
                  { lastStreamedAt: { lt: windowStart } },
              ],
          };
    const result = await prisma.shareLink.updateMany({
        where: {
            id: shareLink.id,
            revoked: false,
            AND: [
                { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
                sessionCondition,
                ...(!activeSession && shareLink.maxPlays !== null
                    ? [{ playCount: { lt: shareLink.maxPlays } }]
                    : []),
            ],
        },
        data: activeSession
            ? { lastStreamedAt: now }
            : {
                  playCount: { increment: 1 },
                  lastStreamedAt: now,
              },
    });
    return result.count === 1;
}

const trackStreamSelect = {
    id: true,
    title: true,
    filePath: true,
    fileModified: true,
} as const;

type ZipTrack = {
    id: string;
    title: string;
    filePath: string;
    fileModified: Date;
    artistName: string;
};

type ZipSource = {
    file: fs.ReadStream;
    input: PassThrough;
};

class ZipArchiveLifecycle {
    readonly waitForAbort: Promise<void>;
    readonly waitForResponse: Promise<void>;
    private readonly sources = new Set<ZipSource>();
    private readonly abortListeners = new Set<() => void>();
    private archiveFinalized = false;
    private abortCalled = false;
    private completed = false;
    private resolveAbort: () => void = () => {};
    private resolveResponse: () => void = () => {};

    constructor(
        private readonly archive: Archiver,
        private readonly res: Response,
    ) {
        this.waitForAbort = new Promise((resolve) => {
            this.resolveAbort = resolve;
        });
        this.waitForResponse = new Promise((resolve) => {
            this.resolveResponse = resolve;
        });
        res.on("close", this.onDisconnect);
        res.on("aborted", this.onDisconnect);
        res.on("finish", this.onFinish);
        archive.on("error", this.onArchiveError);
        archive.on("warning", this.onArchiveWarning);
    }

    isAborted(): boolean {
        return this.abortCalled;
    }

    markArchiveFinalized(): void {
        this.archiveFinalized = true;
    }

    complete(): void {
        this.completed = true;
        this.closeSources();
    }

    abort(error?: Error): void {
        if (this.abortCalled || this.completed) return;
        this.abortCalled = true;
        this.closeSources();
        if (!this.archiveFinalized) this.archive.abort();
        for (const listener of this.abortListeners) listener();
        this.abortListeners.clear();
        this.resolveAbort();
        this.resolveResponse();
        if (error && !this.res.destroyed) this.res.destroy(error);
    }

    appendFile(filePath: string, name: string, date: Date): Promise<boolean> {
        const source = this.createSource(filePath);
        return new Promise((resolve) => {
            let settled = false;
            const settle = (appended: boolean) => {
                if (settled) return;
                settled = true;
                this.archive.off("entry", onEntry);
                this.abortListeners.delete(onAbort);
                if (appended) this.sources.delete(source);
                resolve(appended);
            };
            const onEntry = () => settle(true);
            const onAbort = () => settle(false);
            this.abortListeners.add(onAbort);
            this.archive.once("entry", onEntry);
            this.archive.append(source.input, { name, date });
            source.file.pipe(source.input);
        });
    }

    cleanup(): void {
        this.res.off("close", this.onDisconnect);
        this.res.off("aborted", this.onDisconnect);
        this.res.off("finish", this.onFinish);
        this.archive.off("error", this.onArchiveError);
        this.archive.off("warning", this.onArchiveWarning);
        this.abortListeners.clear();
    }

    private createSource(filePath: string): ZipSource {
        const source = {
            file: fs.createReadStream(filePath),
            input: new PassThrough(),
        };
        this.sources.add(source);
        const onError = (error: Error) => {
            zipLogger.error("Archive source stream failed");
            this.abort(error);
        };
        source.file.once("error", onError);
        source.file.once("close", () => source.file.off("error", onError));
        return source;
    }

    private closeSources(): void {
        for (const source of this.sources) {
            if (!source.file.destroyed) source.file.destroy();
            if (!source.input.destroyed) source.input.end();
        }
        this.sources.clear();
    }

    private readonly onDisconnect = () => {
        if (!this.res.writableFinished) this.abort();
    };

    private readonly onFinish = () => this.resolveResponse();

    private readonly onArchiveError = (error: ArchiverError) => {
        zipLogger.error("Archive stream failed");
        this.abort(error);
    };

    private readonly onArchiveWarning = (error: ArchiverError) => {
        if (error.code === "ENOENT") {
            zipLogger.warn("Archive source file was not found; skipping");
            return;
        }
        zipLogger.error("Archive stream warning");
        this.abort(error);
    };
}

function resolveZipSource(track: ZipTrack): {
    filePath: string;
    name: string;
    date: Date;
} | null {
    const normalizedFilePath = track.filePath.replace(/\\/g, "/");
    const filePath = safeResolvePath(
        config.music.musicPath,
        normalizedFilePath,
    );
    if (!filePath) return null;
    const ext = path.extname(filePath) || ".mp3";
    const safeName = `${track.artistName} - ${track.title}`.replace(
        /[/\\?%*:|"<>]/g,
        "_",
    );
    return { filePath, name: `${safeName}${ext}`, date: track.fileModified };
}

async function finalizeZipArchive(
    archive: Archiver,
    lifecycle: ZipArchiveLifecycle,
): Promise<boolean> {
    const finalizePromise = archive.finalize();
    const finalized = await Promise.race([
        finalizePromise.then(() => true),
        lifecycle.waitForAbort.then(() => false),
    ]);
    if (!finalized) return false;
    lifecycle.markArchiveFinalized();
    await lifecycle.waitForResponse;
    return !lifecycle.isAborted();
}

async function streamZipArchive(
    archive: Archiver,
    res: Response,
    tracks: ReadonlyArray<ZipTrack>,
): Promise<void> {
    const lifecycle = new ZipArchiveLifecycle(archive, res);
    archive.pipe(res);
    try {
        for (const track of tracks) {
            const source = resolveZipSource(track);
            if (!source) {
                zipLogger.warn("Skipping track with unsafe archive path", {
                    trackId: track.id,
                });
                continue;
            }
            const appended = await lifecycle.appendFile(
                source.filePath,
                source.name,
                source.date,
            );
            if (!appended) return;
        }
        if (await finalizeZipArchive(archive, lifecycle)) lifecycle.complete();
    } catch (error) {
        lifecycle.abort(error instanceof Error ? error : undefined);
        throw error;
    } finally {
        lifecycle.cleanup();
    }
}

function resolveNativeCoverPath(nativePath: string): string | null {
    const trimmed = nativePath.replace(/^\/+/, "").trim();
    const candidates = [trimmed];
    if (trimmed.length > 0 && !trimmed.startsWith("albums/")) {
        candidates.push(`albums/${trimmed}`);
    }
    const coversDir = resolveNativeCoversDir();
    for (const candidate of candidates) {
        const resolved = safeResolvePath(coversDir, candidate);
        if (resolved && fs.existsSync(resolved)) {
            return resolved;
        }
    }
    return null;
}

function resolveNativeCoversDir(): string {
    return path.resolve(config.music.transcodeCachePath, "../covers");
}

async function resolveTrackOwnership(
    shareLink: { resourceType: string; resourceId: string },
    trackId: string,
) {
    if (shareLink.resourceType === "track") {
        if (shareLink.resourceId !== trackId) return null;
        return prisma.track.findUnique({
            where: {
                id: trackId,
                ...TRACK_VISIBLE_WHERE,
                ...LOCAL_TRACK_WHERE,
            },
            select: trackStreamSelect,
        });
    }
    if (shareLink.resourceType === "album") {
        return prisma.track.findFirst({
            where: {
                id: trackId,
                albumId: shareLink.resourceId,
                ...TRACK_VISIBLE_WHERE,
                ...LOCAL_TRACK_WHERE,
            },
            select: trackStreamSelect,
        });
    }
    if (shareLink.resourceType === "playlist") {
        const item = await prisma.playlistItem.findFirst({
            where: {
                playlistId: shareLink.resourceId,
                trackId,
                track: { ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
            },
        });
        if (!item) return null;
        return prisma.track.findUnique({
            where: {
                id: trackId,
                ...TRACK_VISIBLE_WHERE,
                ...LOCAL_TRACK_WHERE,
            },
            select: trackStreamSelect,
        });
    }
    return null;
}

async function resolveSharedResource(resourceType: string, resourceId: string) {
    if (resourceType === "playlist") {
        const playlist = await prisma.playlist.findUnique({
            where: { id: resourceId },
            include: {
                user: {
                    select: {
                        username: true,
                    },
                },
                items: {
                    include: playlistItemInclude,
                    orderBy: { sort: "asc" },
                },
                pendingTracks: {
                    orderBy: { sort: "asc" },
                },
            },
        });
        if (!playlist) return null;
        return {
            ...playlist,
            items: playlist.items.map((item) =>
                item.track?.removedAt
                    ? {
                          ...item,
                          playback: {
                              isPlayable: false,
                              reason: "track_removed" as const,
                              message:
                                  "Playback is unavailable because this track was removed from the library.",
                          },
                      }
                    : item,
            ),
        };
    }

    if (resourceType === "album") {
        return prisma.album.findUnique({
            where: { id: resourceId },
            include: {
                artist: {
                    select: {
                        id: true,
                        name: true,
                        mbid: true,
                    },
                },
                tracks: {
                    where: { ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
                    orderBy: [{ discNo: "asc" }, { trackNo: "asc" }],
                    include: {
                        album: {
                            include: {
                                artist: {
                                    select: {
                                        id: true,
                                        name: true,
                                    },
                                },
                            },
                        },
                    },
                },
            },
        });
    }

    return prisma.track.findUnique({
        where: {
            id: resourceId,
            ...TRACK_VISIBLE_WHERE,
            ...LOCAL_TRACK_WHERE,
        },
        include: {
            album: {
                include: {
                    artist: {
                        select: {
                            id: true,
                            name: true,
                        },
                    },
                },
            },
        },
    });
}

/**
 * @openapi
 * /api/share-links:
 *   post:
 *     summary: Create a share link for a playlist, album, or track
 *     tags: [Share Links]
 *     security:
 *       - apiKeyAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - resourceType
 *               - resourceId
 *             properties:
 *               resourceType:
 *                 type: string
 *                 enum: [playlist, album, track]
 *               resourceId:
 *                 type: string
 *               expiresAt:
 *                 type: string
 *                 format: date-time
 *                 description: Must be in the future when the link is created. Omit for no expiry.
 *               maxPlays:
 *                 type: integer
 *                 minimum: 1
 *     responses:
 *       200:
 *         description: Created share link with access path
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Access denied to this playlist
 *       404:
 *         description: Resource not found
 */
router.post("/", requireAuth, async (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        const data = createShareLinkSchema.parse(req.body);
        const userId = req.user.id;
        const role = req.user.role;
        const expiresAt = data.expiresAt ? new Date(data.expiresAt) : null;

        if (data.resourceType === "playlist") {
            const playlist = await prisma.playlist.findUnique({
                where: { id: data.resourceId },
                select: { id: true, userId: true },
            });
            if (!playlist) {
                return res.status(404).json({ error: "Resource not found" });
            }
            if (playlist.userId !== userId && role !== "admin") {
                return res.status(403).json({ error: "Access denied" });
            }
        } else if (data.resourceType === "album") {
            const album = await prisma.album.findUnique({
                where: { id: data.resourceId },
                select: { id: true },
            });
            if (!album) {
                return res.status(404).json({ error: "Resource not found" });
            }
        } else {
            const track = await prisma.track.findUnique({
                where: {
                    id: data.resourceId,
                    ...TRACK_VISIBLE_WHERE,
                    ...LOCAL_TRACK_WHERE,
                },
                select: { id: true },
            });
            if (!track) {
                return res.status(404).json({ error: "Resource not found" });
            }
        }

        if (isExpired(expiresAt)) {
            return sendRouteError(res, 400, "Expiry must be in the future");
        }
        const token = crypto.randomBytes(32).toString("hex");
        const shareLink = await prisma.shareLink.create({
            data: {
                token,
                userId,
                resourceType: data.resourceType,
                resourceId: data.resourceId,
                expiresAt,
                maxPlays: data.maxPlays,
            },
        });

        res.json({
            ...shareLink,
            accessPath: `/api/share-links/access/${shareLink.token}`,
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Create share link failed", { status: 500 });
        res.status(500).json({ error: "Failed to create share link" });
    }
});

/**
 * @openapi
 * /api/share-links:
 *   get:
 *     summary: List non-revoked share links for the current user
 *     tags: [Share Links]
 *     security:
 *       - apiKeyAuth: []
 *     responses:
 *       200:
 *         description: Share links for current user
 *       401:
 *         description: Not authenticated
 */
router.get("/", requireAuth, async (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        const userId = req.user.id;
        const links = await prisma.shareLink.findMany({
            where: {
                userId,
                revoked: false,
            },
            orderBy: { createdAt: "desc" },
        });

        res.json(
            links.map((link) => ({
                ...link,
                accessPath: `/api/share-links/access/${link.token}`,
            })),
        );
    } catch {
        shareLog.error("List share links failed", { status: 500 });
        res.status(500).json({ error: "Failed to list share links" });
    }
});

/**
 * @openapi
 * /api/share-links/{id}:
 *   delete:
 *     summary: Revoke a share link owned by the current user
 *     tags: [Share Links]
 *     security:
 *       - apiKeyAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: Share link ID
 *     responses:
 *       200:
 *         description: Share link revoked
 *       401:
 *         description: Not authenticated
 *       404:
 *         description: Share link not found
 */
router.delete("/:id", requireAuth, async (req, res) => {
    try {
        if (!req.user) {
            return res.status(401).json({ error: "Not authenticated" });
        }
        const { id } = shareLinkIdSchema.parse(req.params);
        const userId = req.user.id;

        const existing = await prisma.shareLink.findFirst({
            where: {
                id,
                userId,
            },
            select: { id: true },
        });

        if (!existing) {
            return res.status(404).json({ error: "Share link not found" });
        }

        await prisma.shareLink.update({
            where: { id },
            data: { revoked: true },
        });

        res.json({ success: true });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Revoke share link failed", { status: 500 });
        res.status(500).json({ error: "Failed to revoke share link" });
    }
});

/**
 * @openapi
 * /api/share-links/access/{token}:
 *   get:
 *     summary: Access a shared playlist, album, or track by token
 *     tags: [Share Links]
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Share token
 *     responses:
 *       200:
 *         description: Shared resource payload
 *       404:
 *         description: Share link not found
 */
router.get("/access/:token", async (req, res) => {
    try {
        const { token } = shareTokenSchema.parse(req.params);

        const shareLink = await validateShareLink(token);
        if (!shareLink) {
            return res.status(404).json({ error: "Share link not found" });
        }

        const resource = await resolveSharedResource(
            shareLink.resourceType,
            shareLink.resourceId,
        );
        if (!resource) {
            return res.status(404).json({ error: "Share link not found" });
        }

        if (!(await consumeShareSession(shareLink))) {
            return sendRouteError(res, 404, "Share link not found");
        }

        res.json({
            resourceType: shareLink.resourceType,
            resource,
        });
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Access share link failed", { status: 500 });
        res.status(500).json({ error: "Failed to access share link" });
    }
});

/**
 * @openapi
 * /api/share-links/access/{token}/stream/{trackId}:
 *   get:
 *     tags: [Share Links]
 *     summary: Stream a track via share link
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: trackId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: download
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Audio stream
 *       404:
 *         description: Share link or track not found
 */
router.get("/access/:token/stream/:trackId", async (req, res) => {
    try {
        const { token } = shareTokenSchema.parse({ token: req.params.token });
        const trackId = z.string().trim().min(1).parse(req.params.trackId);

        const shareLink = await validateShareLink(token);
        if (!shareLink) {
            return res.status(404).json({ error: "Share link not found" });
        }

        const track = await resolveTrackOwnership(shareLink, trackId);
        if (!track) {
            return res.status(404).json({ error: "Track not found" });
        }

        if (!track.filePath || !track.fileModified) {
            return res
                .status(404)
                .json({ error: "Track not available for streaming" });
        }

        const normalizedFilePath = track.filePath.replace(/\\/g, "/");
        const absolutePath = safeResolvePath(
            config.music.musicPath,
            normalizedFilePath,
        );
        if (!absolutePath) {
            return res
                .status(404)
                .json({ error: "Track not available for streaming" });
        }

        if (!(await consumeShareSession(shareLink))) {
            return sendRouteError(res, 404, "Share link not found");
        }

        const streamingService = new AudioStreamingService(
            config.music.musicPath,
            config.music.transcodeCachePath,
            config.music.transcodeCacheMaxGb,
        );

        try {
            const { filePath, mimeType } =
                await streamingService.getStreamFilePath(
                    track.id,
                    "original",
                    track.fileModified,
                    absolutePath,
                );

            if (req.query.download === "true") {
                res.setHeader(
                    "Content-Disposition",
                    `attachment; filename="${path.basename(filePath)}"`,
                );
            }

            await streamingService.streamFileWithRangeSupport(
                req,
                res,
                filePath,
                mimeType,
            );
        } finally {
            streamingService.destroy();
        }
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Share stream failed", { status: 500 });
        res.status(500).json({ error: "Failed to stream shared track" });
    }
});

/**
 * @openapi
 * /api/share-links/access/{token}/zip:
 *   get:
 *     tags: [Share Links]
 *     summary: Download all tracks in a share as a ZIP archive
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: ZIP archive of all tracks
 *         content:
 *           application/zip:
 *             schema:
 *               type: string
 *               format: binary
 *       404:
 *         description: Share link not found
 */
router.get("/access/:token/zip", async (req, res) => {
    try {
        const { token } = shareTokenSchema.parse({ token: req.params.token });

        const shareLink = await validateShareLink(token);
        if (!shareLink) {
            return res.status(404).json({ error: "Share link not found" });
        }

        let tracks: {
            id: string;
            title: string;
            filePath: string | null;
            fileModified: Date | null;
            artistName: string;
        }[] = [];

        if (shareLink.resourceType === "track") {
            const track = await prisma.track.findUnique({
                where: {
                    id: shareLink.resourceId,
                    ...TRACK_VISIBLE_WHERE,
                    ...LOCAL_TRACK_WHERE,
                },
                select: {
                    id: true,
                    title: true,
                    filePath: true,
                    fileModified: true,
                    album: { select: { artist: { select: { name: true } } } },
                },
            });
            if (track) {
                tracks = [
                    {
                        id: track.id,
                        title: track.title,
                        filePath: track.filePath,
                        fileModified: track.fileModified,
                        artistName: track.album.artist.name,
                    },
                ];
            }
        } else if (shareLink.resourceType === "album") {
            const album = await prisma.album.findUnique({
                where: { id: shareLink.resourceId },
                select: {
                    artist: { select: { name: true } },
                    tracks: {
                        where: { ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
                        orderBy: [{ discNo: "asc" }, { trackNo: "asc" }],
                        select: {
                            id: true,
                            title: true,
                            filePath: true,
                            fileModified: true,
                        },
                    },
                },
            });
            if (album) {
                tracks = album.tracks.map((t) => ({
                    ...t,
                    artistName: album.artist.name,
                }));
            }
        } else if (shareLink.resourceType === "playlist") {
            const items = await prisma.playlistItem.findMany({
                where: {
                    playlistId: shareLink.resourceId,
                    track: { ...TRACK_VISIBLE_WHERE, ...LOCAL_TRACK_WHERE },
                },
                orderBy: { sort: "asc" },
                select: {
                    track: {
                        select: {
                            id: true,
                            title: true,
                            filePath: true,
                            fileModified: true,
                            album: {
                                select: { artist: { select: { name: true } } },
                            },
                        },
                    },
                },
            });
            tracks = items.flatMap((item) => {
                if (!item.track) {
                    return [];
                }
                return [
                    {
                        id: item.track.id,
                        title: item.track.title,
                        filePath: item.track.filePath,
                        fileModified: item.track.fileModified,
                        artistName: item.track.album.artist.name,
                    },
                ];
            });
        }

        const streamableTracks = tracks.filter(
            (
                t,
            ): t is {
                id: string;
                title: string;
                filePath: string;
                fileModified: Date;
                artistName: string;
            } => t.filePath !== null && t.fileModified !== null,
        );
        if (streamableTracks.length === 0) {
            return res
                .status(404)
                .json({ error: "No streamable tracks found" });
        }

        if (!(await consumeShareSession(shareLink))) {
            return sendRouteError(res, 404, "Share link not found");
        }

        // archiver v8 is ESM-only with named class exports; node 24 loads it via require(esm)
        const { ZipArchive } = await import("archiver");
        const archive = new ZipArchive({ zlib: { level: 0 } });

        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
            "Content-Disposition",
            `attachment; filename="soundspan-share.zip"`,
        );

        await streamZipArchive(archive, res, streamableTracks);
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Share zip failed", { headersSent: res.headersSent });
        if (!res.headersSent) {
            sendInternalRouteError(res, "Failed to create zip archive");
        }
    }
});

/**
 * @openapi
 * /api/share-links/access/{token}/cover:
 *   get:
 *     tags: [Share Links]
 *     summary: Proxy cover art via share link
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: url
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Cover image
 *       404:
 *         description: Share link not found or image unavailable
 */
router.get("/access/:token/cover", async (req, res) => {
    try {
        const { token } = shareTokenSchema.parse({ token: req.params.token });

        const shareLink = await validateShareLink(token);
        if (!shareLink) {
            return res.status(404).json({ error: "Share link not found" });
        }

        const url = req.query.url;
        if (!url || typeof url !== "string") {
            return res.status(400).json({ error: "Missing url parameter" });
        }

        if (url.startsWith("native:")) {
            const nativePath = url.slice("native:".length);
            const filePath = resolveNativeCoverPath(nativePath);
            if (!filePath) {
                return res.status(404).json({ error: "Cover image not found" });
            }
            res.setHeader("Content-Type", "image/jpeg");
            res.setHeader("Cache-Control", "private, no-store");
            return sendFileFromRoot(res, filePath, resolveNativeCoversDir());
        }

        const result = await fetchExternalImage({ url });
        if (!result.ok) {
            return res.status(404).json({ error: "Cover image not found" });
        }

        const contentType = detectImageMime(result.buffer);
        if (!contentType) {
            return res.status(404).json({ error: "Cover image not found" });
        }

        res.setHeader("Content-Type", contentType);
        res.setHeader("Content-Disposition", "inline");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        if (result.etag) {
            res.setHeader("ETag", result.etag);
        }
        res.send(result.buffer);
    } catch (error) {
        if (error instanceof z.ZodError) {
            return res
                .status(400)
                .json({ error: "Invalid request", details: error.issues });
        }
        shareLog.error("Share cover proxy failed", { status: 500 });
        res.status(500).json({ error: "Failed to proxy cover image" });
    }
});

export default router;
