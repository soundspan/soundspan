import { Request, Response, NextFunction } from "express";
import { logger } from "../utils/logger";
import { prisma } from "../utils/db";
import { findApiKeyRecord, isApiKeyExpired } from "../utils/apiKeyHash";
import jwt from "jsonwebtoken";
import { sendRouteError } from "../utils/routeErrorResponse";
import { readCookie } from "../utils/cookies";
import { allowsQueueDashboardRequest } from "./queueDashboardCsrf";
import { queueDashboardCookieName } from "./queueDashboardCookie";

/** Purpose claim required for queue-dashboard session tokens. */
export const QUEUE_DASHBOARD_TOKEN_PURPOSE = "queue-dashboard";

/** Queue-dashboard session lifetime in seconds. */
export const QUEUE_DASHBOARD_TTL_SECONDS = 15 * 60;
export const BACKUP_DOWNLOAD_TOKEN_PURPOSE = "backup-download";
export const BACKUP_DOWNLOAD_TTL_SECONDS = 5 * 60;

// JWT_SECRET is required - SESSION_SECRET (a required, stable deploy secret;
// docker-entrypoint.sh fails fast when it is missing) is the fallback.
const JWT_SECRET = process.env.JWT_SECRET || process.env.SESSION_SECRET;

if (!JWT_SECRET) {
    throw new Error(
        "JWT_SECRET or SESSION_SECRET environment variable is required for authentication",
    );
}

// Type assertion after validation - JWT_SECRET is guaranteed to be a string
const JWT_SECRET_VALIDATED: string = JWT_SECRET;

class AuthBackendUnavailableError extends Error {
    constructor(cause: unknown) {
        super("Authentication backend unavailable", { cause });
        this.name = "AuthBackendUnavailableError";
    }
}

declare global {
    namespace Express {
        interface Request {
            user?: {
                id: string;
                username: string;
                role: string;
            };
        }
    }
}

export interface AuthenticatedRequest extends Request {
    user: {
        id: string;
        username: string;
        role: string;
    };
}

export interface JWTPayload {
    userId: string;
    username?: string;
    role?: string;
    tokenVersion?: number;
    type?: string;
    purpose?: string;
    downloadId?: string;
}

function isJwtPayloadShape(value: unknown): value is { userId: string } {
    return (
        typeof value === "object" &&
        value !== null &&
        "userId" in value &&
        typeof value.userId === "string"
    );
}

/** Creates a short-lived access token for authenticated API flows. */
export function generateToken(user: {
    id: string;
    username: string;
    role: string;
    tokenVersion: number;
}): string {
    return jwt.sign(
        {
            userId: user.id,
            username: user.username,
            role: user.role,
            tokenVersion: user.tokenVersion,
        },
        JWT_SECRET_VALIDATED,
        { expiresIn: "24h" },
    );
}

/** Create a short-lived token accepted only by the queue-dashboard mount. */
export function generateQueueDashboardToken(user: {
    id: string;
    tokenVersion: number;
}): string {
    return jwt.sign(
        {
            userId: user.id,
            tokenVersion: user.tokenVersion,
            purpose: QUEUE_DASHBOARD_TOKEN_PURPOSE,
        },
        JWT_SECRET_VALIDATED,
        { expiresIn: QUEUE_DASHBOARD_TTL_SECONDS },
    );
}

/** Create a one-use token accepted only by the backup download route. */
export function generateBackupDownloadToken(
    user: {
        id: string;
        tokenVersion: number;
    },
    downloadId: string,
): string {
    return jwt.sign(
        {
            userId: user.id,
            tokenVersion: user.tokenVersion,
            purpose: BACKUP_DOWNLOAD_TOKEN_PURPOSE,
            downloadId,
        },
        JWT_SECRET_VALIDATED,
        { expiresIn: BACKUP_DOWNLOAD_TTL_SECONDS },
    );
}

/** Creates a long-lived refresh token tied to the user's token version. */
export function generateRefreshToken(user: {
    id: string;
    tokenVersion: number;
}): string {
    return jwt.sign(
        {
            userId: user.id,
            tokenVersion: user.tokenVersion,
            type: "refresh",
        },
        JWT_SECRET_VALIDATED,
        { expiresIn: "30d" },
    );
}

/**
 * Verify an HS256 access/refresh token against the validated JWT secret and
 * require an object payload with a string `userId`. The `algorithms` pin
 * prevents a token from being accepted under a different (weaker or `none`)
 * algorithm, and centralizes secret resolution so callers never re-read
 * `process.env` inline. Throws on an invalid, expired, wrong-algorithm, or
 * malformed token.
 */
export function verifyAuthToken(token: string): JWTPayload {
    const payload = jwt.verify(token, JWT_SECRET_VALIDATED, {
        algorithms: ["HS256"],
    });
    if (!isJwtPayloadShape(payload)) {
        throw new Error("Malformed token payload");
    }
    // Runtime validation above establishes the required JWTPayload invariant.
    return payload as JWTPayload;
}

/**
 * Verify a credential presented for direct API/socket access as a short-lived
 * access token. Delegates to `verifyAuthToken` (HS256-pinned, single validated
 * secret) and rejects all non-access token types, including refresh tokens.
 * Only tokens minted without a `type` or `purpose` claim are accepted. Throws
 * on an invalid, expired, wrong-algorithm, malformed, or non-access token.
 */
export function verifyAccessToken(token: string): JWTPayload {
    const payload = verifyAuthToken(token);
    if (payload.type !== undefined || payload.purpose !== undefined) {
        throw new Error("Token is not an access token");
    }
    return payload;
}

/**
 * Resolve an access token to its user, enforcing token type (via
 * `verifyAccessToken`) and `tokenVersion` freshness. Returns `null` when the
 * user no longer exists or the token predates a password change. Throws a JWT
 * verification error for invalid credentials and a typed availability error
 * when the user lookup fails.
 */
async function resolveTokenUser(
    decoded: JWTPayload,
): Promise<{ id: string; username: string; role: string } | null> {
    let user;
    try {
        user = await prisma.user.findUnique({
            where: { id: decoded.userId },
            select: {
                id: true,
                username: true,
                role: true,
                tokenVersion: true,
            },
        });
    } catch (cause) {
        throw new AuthBackendUnavailableError(cause);
    }
    if (!user) {
        return null;
    }
    // Validate tokenVersion - reject if password was changed
    if (
        decoded.tokenVersion === undefined ||
        decoded.tokenVersion !== user.tokenVersion
    ) {
        return null;
    }
    return { id: user.id, username: user.username, role: user.role };
}

async function resolveAccessTokenUser(
    token: string,
): Promise<{ id: string; username: string; role: string } | null> {
    return resolveTokenUser(verifyAccessToken(token));
}

async function resolveQueueDashboardTokenUser(
    token: string,
): Promise<{ id: string; username: string; role: string } | null> {
    const payload = verifyAuthToken(token);
    if (payload.purpose !== QUEUE_DASHBOARD_TOKEN_PURPOSE) {
        throw new Error("Token is not a queue dashboard token");
    }
    return resolveTokenUser(payload);
}

async function authenticateQueueDashboardCookie(req: Request) {
    const token = readCookie(req, queueDashboardCookieName(req));
    if (!token) return null;
    try {
        return await resolveQueueDashboardTokenUser(token);
    } catch (cause) {
        if (cause instanceof AuthBackendUnavailableError) throw cause;
        logger.debug("Queue dashboard token validation failed", cause);
        return null;
    }
}

async function authenticateQueueDashboardRequest(req: Request) {
    const headerUser = await authenticateRequest(req);
    if (headerUser) return { user: headerUser, source: "header" as const };
    const user = await authenticateQueueDashboardCookie(req);
    return user ? { user, source: "cookie" as const } : null;
}

function sendAuthBackendUnavailable(res: Response, cause: unknown): Response {
    logger.warn("Authentication backend unavailable", cause);
    return sendRouteError(res, 503, "Authentication service unavailable", {
        code: "AUTH_BACKEND_UNAVAILABLE",
    });
}

/**
 * Helper function to authenticate a request using an API key or JWT
 * @param req Express request object
 * @param checkQueryToken Whether to check for token in query params (for streaming)
 * @returns User object if authenticated, null otherwise
 * @throws AuthBackendUnavailableError when credential persistence cannot be read
 */
async function authenticateRequest(
    req: Request,
    checkQueryToken: boolean = false,
): Promise<{ id: string; username: string; role: string } | null> {
    // Check for API key in X-API-Key header
    const apiKey = req.headers["x-api-key"] as string;
    if (apiKey) {
        try {
            const apiKeyRecord = await findApiKeyRecord(apiKey, (key) =>
                prisma.apiKey.findUnique({
                    where: { key },
                    include: {
                        user: {
                            select: { id: true, username: true, role: true },
                        },
                    },
                }),
            );

            if (
                apiKeyRecord &&
                apiKeyRecord.user &&
                !isApiKeyExpired(apiKeyRecord.createdAt)
            ) {
                // Update last used timestamp (async, don't block)
                prisma.apiKey
                    .update({
                        where: { id: apiKeyRecord.id },
                        data: { lastUsed: new Date() },
                    })
                    .catch((err) => {
                        logger.debug("Failed to update API key lastUsed", err);
                    });

                return apiKeyRecord.user;
            }
        } catch (cause) {
            throw new AuthBackendUnavailableError(cause);
        }
    }

    // Check for token in query param (for streaming URLs)
    if (checkQueryToken) {
        const tokenParam = req.query.token as string;
        if (tokenParam) {
            try {
                const user = await resolveAccessTokenUser(tokenParam);
                if (user) return user;
            } catch (cause) {
                if (cause instanceof AuthBackendUnavailableError) {
                    throw cause;
                }
                logger.debug("Query token validation failed", cause);
            }
        }
    }

    // Check JWT token in Authorization header
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ")
        ? authHeader.substring(7)
        : null;

    if (token) {
        try {
            const user = await resolveAccessTokenUser(token);
            if (user) return user;
        } catch (cause) {
            if (cause instanceof AuthBackendUnavailableError) {
                throw cause;
            }
            logger.debug("Bearer token validation failed", cause);
        }
    }

    return null;
}

/** Enforces authenticated access and attaches the resolved user to `req.user`. */
export async function requireAuth(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    let user;
    try {
        user = await authenticateRequest(req, false);
    } catch (cause) {
        if (cause instanceof AuthBackendUnavailableError) {
            logger.warn("Authentication backend unavailable", cause);
            return sendRouteError(
                res,
                503,
                "Authentication service unavailable",
                { code: "AUTH_BACKEND_UNAVAILABLE" },
            );
        }
        throw cause;
    }
    if (user) {
        req.user = user;
        return next();
    }
    return res
        .status(401)
        .json({ error: "Not authenticated", code: "AUTH_REQUIRED" });
}

/** Rejects API-key transport for operations that require an interactive user. */
export function requireInteractiveSession(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    // Interactive password/current-factor step-up is a documented frontend follow-up outside this slice.
    if (req.headers["x-api-key"] !== undefined) {
        return sendRouteError(
            res,
            403,
            "Interactive session authentication required",
        );
    }
    return next();
}

/** Enforces administrator role access after `requireAuth` has populated `req.user`. */
export async function requireAdmin(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    if (!req.user || req.user.role !== "admin") {
        return res.status(403).json({ error: "Admin access required" });
    }
    next();
}

// For streaming URLs that may use query params or need special handling
/** Authenticates via API key, query token, or bearer token for media routes. */
export async function requireAuthOrToken(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    let user;
    try {
        user = await authenticateRequest(req, true);
    } catch (cause) {
        if (cause instanceof AuthBackendUnavailableError) {
            logger.warn("Authentication backend unavailable", cause);
            return sendRouteError(
                res,
                503,
                "Authentication service unavailable",
                { code: "AUTH_BACKEND_UNAVAILABLE" },
            );
        }
        throw cause;
    }
    if (user) {
        req.user = user;
        return next();
    }

    return res
        .status(401)
        .json({ error: "Not authenticated", code: "AUTH_REQUIRED" });
}

/**
 * Authorize the Bull Board mount through normal header auth or its dedicated
 * cookie. The cookie is path-scoped, SameSite=Strict, 15-minute,
 * purpose-bound, and HttpOnly, so it reaches only Bull Board's same-origin UI
 * and XHR rather than becoming a general application credential. SameSite
 * still admits same-site origins, so cookie-authenticated writes must also
 * pass the same-origin check in queueDashboardCsrf.ts.
 */
export async function requireQueueDashboardAccess(
    req: Request,
    res: Response,
    next: NextFunction,
) {
    let auth;
    try {
        auth = await authenticateQueueDashboardRequest(req);
    } catch (cause) {
        if (cause instanceof AuthBackendUnavailableError) {
            return sendAuthBackendUnavailable(res, cause);
        }
        throw cause;
    }
    if (!auth) {
        return sendRouteError(res, 401, "Not authenticated", {
            code: "AUTH_REQUIRED",
        });
    }
    const { user, source } = auth;
    if (user.role !== "admin") {
        return sendRouteError(res, 403, "Admin access required");
    }
    if (
        !allowsQueueDashboardRequest(
            source,
            req.method,
            req.headers["sec-fetch-site"],
            req.headers.origin,
            req.host,
        )
    ) {
        return sendRouteError(res, 403, "Cross-origin request denied", {
            code: "CROSS_ORIGIN_REQUEST",
        });
    }
    req.user = user;
    return next();
}
