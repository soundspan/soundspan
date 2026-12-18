import swaggerJsdoc from "swagger-jsdoc";
import { config } from "../config";
import {
    BRAND_API_DESCRIPTION,
    BRAND_API_TITLE,
    BRAND_NAME,
    BRAND_SITE_URL,
} from "./brand";
import { resolveAppVersion } from "./appVersion";

/** Operations that override the default bearer/API-key requirement. */
export const ANONYMOUS_OPERATIONS = [
    ["/api/auth/config", "get"],
    ["/api/auth/oidc/login", "get"],
    ["/api/auth/oidc/callback", "get"],
    ["/api/auth/oidc/exchange", "post"],
    ["/api/auth/oidc/confirm-link", "post"],
    ["/api/auth/oidc/redeem-invite", "post"],
    ["/api/auth/login", "post"],
    ["/api/auth/logout", "post"],
    ["/api/auth/refresh", "post"],
    ["/api/auth/register", "post"],
    ["/api/onboarding/register", "post"],
    ["/api/onboarding/status", "get"],
    ["/api/restore/status", "get"],
    ["/api/restore/uploads", "post"],
    ["/api/restore/uploads/{uploadId}/chunks/{index}", "put"],
    ["/api/restore/uploads/{uploadId}/complete", "post"],
    ["/api/restore/uploads/{uploadId}", "delete"],
    ["/api/device-link/verify", "post"],
    ["/api/share-links/access/{token}", "get"],
    ["/api/share-links/access/{token}/stream/{trackId}", "get"],
    ["/api/share-links/access/{token}/zip", "get"],
    ["/api/share-links/access/{token}/cover", "get"],
    ["/health", "get"],
    ["/health/live", "get"],
    ["/health/ready", "get"],
    ["/api/health", "get"],
    ["/api/health/live", "get"],
    ["/api/health/ready", "get"],
    ["/api/webhooks/lidarr/verify", "get"],
] as const;

const API_VERSION = resolveAppVersion();

const options: swaggerJsdoc.Options = {
    definition: {
        openapi: "3.0.0",
        info: {
            title: BRAND_API_TITLE,
            version: API_VERSION,
            description: BRAND_API_DESCRIPTION,
            contact: {
                name: BRAND_NAME,
                url: BRAND_SITE_URL,
            },
        },
        servers: [
            {
                url: `http://localhost:${config.port}`,
                description: "Development server",
            },
        ],
        components: {
            securitySchemes: {
                apiKeyAuth: {
                    type: "apiKey",
                    in: "header",
                    name: "X-API-Key",
                    description: "API key authentication (client integrations)",
                },
                bearerAuth: {
                    type: "http",
                    scheme: "bearer",
                    bearerFormat: "JWT",
                    description: "Short-lived access token returned by login",
                },
                federationPeerAuth: {
                    type: "http",
                    scheme: "bearer",
                    bearerFormat: "opaque peer token",
                    description:
                        "Scoped federation peer credential issued by an administrator",
                },
                backupDownloadCookie: {
                    type: "apiKey",
                    in: "cookie",
                    name: "soundspan-backup",
                    description:
                        "One-use backup download credential set by POST /api/backup/session; HttpOnly, SameSite=Strict, path /api/backup/download, 5-minute lifetime, named __Secure-soundspan-backup when secure cookies are on",
                },
            },
            schemas: {
                User: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        username: { type: "string" },
                        role: { type: "string", enum: ["user", "admin"] },
                        createdAt: { type: "string", format: "date-time" },
                    },
                },
                LoginUser: {
                    type: "object",
                    additionalProperties: false,
                    required: ["id", "username", "displayName", "role"],
                    properties: {
                        id: { type: "string" },
                        username: { type: "string" },
                        displayName: { type: "string", nullable: true },
                        role: { type: "string", enum: ["user", "admin"] },
                    },
                },
                LoginTokenResponse: {
                    type: "object",
                    additionalProperties: false,
                    required: ["token", "refreshToken", "user"],
                    properties: {
                        token: { type: "string" },
                        refreshToken: { type: "string" },
                        user: { $ref: "#/components/schemas/LoginUser" },
                    },
                },
                LoginTwoFactorChallenge: {
                    type: "object",
                    additionalProperties: false,
                    required: ["requires2FA", "message"],
                    properties: {
                        requires2FA: { type: "boolean", enum: [true] },
                        message: { type: "string" },
                    },
                },
                Artist: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        mbid: { type: "string" },
                        name: { type: "string" },
                        heroUrl: { type: "string", nullable: true },
                        summary: { type: "string", nullable: true },
                    },
                },
                Album: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        rgMbid: { type: "string" },
                        artistId: { type: "string" },
                        title: { type: "string" },
                        year: { type: "integer", nullable: true },
                        coverUrl: { type: "string", nullable: true },
                        primaryType: { type: "string" },
                    },
                },
                Track: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        albumId: { type: "string" },
                        title: { type: "string" },
                        trackNo: { type: "integer" },
                        duration: { type: "integer" },
                        filePath: { type: "string" },
                    },
                },
                ApiKey: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        name: { type: "string" },
                        lastUsed: { type: "string", format: "date-time" },
                        createdAt: { type: "string", format: "date-time" },
                        expiresAt: { type: "string", format: "date-time" },
                    },
                },
                Error: {
                    type: "object",
                    properties: {
                        error: { type: "string" },
                    },
                },
            },
        },
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
    },
    apis: [
        "./src/routes/*.ts",
        "./src/routes/auth/*.ts",
        "./src/routes/library/*.ts",
    ],
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function applyAnonymousSecurity(document: object): void {
    if (!("paths" in document) || !isRecord(document.paths)) return;
    for (const [operationPath, method] of ANONYMOUS_OPERATIONS) {
        const pathItem = document.paths[operationPath];
        if (!isRecord(pathItem)) continue;
        const operation = pathItem[method];
        if (isRecord(operation)) {
            operation.security = [];
        }
    }
}

export const swaggerSpec = swaggerJsdoc(options);
applyAnonymousSecurity(swaggerSpec);
