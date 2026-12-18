jest.mock("../../config", () => ({ config: { port: 3006 } }));

type HttpMethod = "get" | "post" | "delete" | "options";

interface AuthExpectation {
    method: HttpMethod;
    path: string;
}

const AUTH_MATRIX: AuthExpectation[] = [
    { method: "get", path: "/api/device-link/status/{code}" },
    {
        method: "options",
        path: "/api/podcasts/{id}/cover",
    },
    {
        method: "get",
        path: "/api/podcasts/{id}/cover",
    },
    {
        method: "options",
        path: "/api/podcasts/episodes/{episodeId}/cover",
    },
    {
        method: "get",
        path: "/api/podcasts/episodes/{episodeId}/cover",
    },
    { method: "get", path: "/api/federation/v1/manifest" },
    { method: "get", path: "/api/auth/me" },
    { method: "post", path: "/api/api-keys" },
    { method: "post", path: "/api/onboarding/complete" },
    { method: "post", path: "/api/share-links" },
];

const INTERACTIVE_MANAGEMENT_OPERATIONS = [
    ["post", "/api/api-keys"],
    ["delete", "/api/api-keys/{id}"],
    ["post", "/api/auth/2fa/setup"],
    ["post", "/api/auth/2fa/enable"],
    ["post", "/api/auth/2fa/disable"],
    ["post", "/api/backup/session"],
] as const;

function operationSecurity(spec: any, expectation: AuthExpectation): unknown {
    const operation = spec.paths?.[expectation.path]?.[expectation.method];
    if (!operation) {
        throw new Error(
            `Missing OpenAPI operation: ${expectation.method.toUpperCase()} ${expectation.path}`,
        );
    }
    return operation.security ?? spec.security;
}

describe("OpenAPI authentication contract", () => {
    beforeEach(() => {
        jest.resetModules();
    });

    test("matches the runtime anonymous/protected operation matrix", () => {
        const { swaggerSpec, ANONYMOUS_OPERATIONS } = require("../swagger");
        for (const [path, method] of ANONYMOUS_OPERATIONS) {
            expect(swaggerSpec.paths[path]?.[method]?.security).toEqual([]);
        }
        for (const [path, item] of Object.entries(swaggerSpec.paths)) {
            for (const [method, operation] of Object.entries(
                item as Record<string, { security?: unknown }>,
            )) {
                if (
                    Array.isArray(operation.security) &&
                    operation.security.length === 0
                ) {
                    expect(ANONYMOUS_OPERATIONS).toContainEqual([path, method]);
                }
            }
        }
        for (const path of [
            "/health",
            "/health/live",
            "/health/ready",
            "/api/health",
            "/api/health/live",
            "/api/health/ready",
        ]) {
            expect(swaggerSpec.paths[path]?.get?.security).toEqual([]);
        }
        for (const expectation of AUTH_MATRIX) {
            expect(operationSecurity(swaggerSpec, expectation)).not.toEqual([]);
        }
    });

    test("documents both runtime login success shapes", () => {
        const { swaggerSpec } = require("../swagger");
        const responseSchema =
            swaggerSpec.paths["/api/auth/login"].post.responses["200"].content[
                "application/json"
            ].schema;

        expect(responseSchema.oneOf).toEqual([
            { $ref: "#/components/schemas/LoginTokenResponse" },
            { $ref: "#/components/schemas/LoginTwoFactorChallenge" },
        ]);
        expect(swaggerSpec.components.schemas.LoginTokenResponse).toEqual(
            expect.objectContaining({
                required: ["token", "refreshToken", "user"],
            }),
        );
        expect(swaggerSpec.components.schemas.LoginTwoFactorChallenge).toEqual(
            expect.objectContaining({
                required: ["requires2FA", "message"],
                properties: expect.objectContaining({
                    requires2FA: expect.objectContaining({ enum: [true] }),
                }),
            }),
        );
    });

    test("exactly documents the three OIDC POST operation contracts", () => {
        const { swaggerSpec } = require("../swagger");
        const operations = swaggerSpec.paths;

        expect(operations["/api/auth/oidc/exchange"].post).toEqual({
            summary: "Exchange a one-time OIDC code for login tokens",
            tags: ["Authentication"],
            security: [],
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            required: ["code"],
                            properties: {
                                code: {
                                    type: "string",
                                    minLength: 1,
                                    maxLength: 256,
                                    pattern: "^[A-Za-z0-9_-]+$",
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Login tokens and user",
                    content: {
                        "application/json": {
                            schema: {
                                $ref: "#/components/schemas/LoginTokenResponse",
                            },
                        },
                    },
                },
                400: { description: "Invalid request" },
                401: { description: "Invalid or expired code" },
            },
        });
        expect(operations["/api/auth/oidc/confirm-link"].post).toEqual({
            summary: "Confirm an OIDC account link with local credentials",
            tags: ["Authentication"],
            security: [],
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            required: ["linkToken", "password"],
                            properties: {
                                linkToken: {
                                    type: "string",
                                    minLength: 1,
                                    maxLength: 256,
                                    pattern: "^[A-Za-z0-9_-]+$",
                                },
                                password: {
                                    type: "string",
                                    format: "password",
                                    minLength: 1,
                                },
                                twoFactorToken: {
                                    type: "string",
                                    minLength: 1,
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Login response or 2FA challenge",
                    content: {
                        "application/json": {
                            schema: {
                                oneOf: [
                                    {
                                        $ref: "#/components/schemas/LoginTokenResponse",
                                    },
                                    {
                                        $ref: "#/components/schemas/LoginTwoFactorChallenge",
                                    },
                                ],
                            },
                        },
                    },
                },
                400: { description: "Invalid request" },
                401: { description: "Invalid credentials or link" },
                500: { description: "Failed to link OIDC account" },
            },
        });
        expect(operations["/api/auth/oidc/redeem-invite"].post).toEqual({
            summary: "Redeem an invite for OIDC account provisioning",
            tags: ["Authentication"],
            security: [],
            requestBody: {
                required: true,
                content: {
                    "application/json": {
                        schema: {
                            type: "object",
                            required: ["inviteToken", "inviteCode"],
                            properties: {
                                inviteToken: {
                                    type: "string",
                                    minLength: 1,
                                    maxLength: 256,
                                    pattern: "^[A-Za-z0-9_-]+$",
                                },
                                inviteCode: {
                                    type: "string",
                                    minLength: 1,
                                },
                            },
                        },
                    },
                },
            },
            responses: {
                200: {
                    description: "Login tokens and provisioned user",
                    content: {
                        "application/json": {
                            schema: {
                                $ref: "#/components/schemas/LoginTokenResponse",
                            },
                        },
                    },
                },
                400: { description: "Invalid invite code" },
                401: { description: "Invalid or expired invite" },
                500: { description: "Failed to redeem OIDC invite" },
            },
        });
    });

    test("excludes API keys from interactive credential-management operations", () => {
        const { swaggerSpec } = require("../swagger");

        for (const [method, path] of INTERACTIVE_MANAGEMENT_OPERATIONS) {
            expect(swaggerSpec.paths[path][method].security).toEqual([
                { bearerAuth: [] },
            ]);
        }
    });

    test("documents the backup download as cookie-only", () => {
        const { swaggerSpec } = require("../swagger");

        expect(swaggerSpec.paths["/api/backup/download"].get.security).toEqual([
            { backupDownloadCookie: [] },
        ]);
        expect(
            swaggerSpec.components.securitySchemes.backupDownloadCookie,
        ).toEqual(
            expect.objectContaining({
                type: "apiKey",
                in: "cookie",
                name: "soundspan-backup",
            }),
        );
    });
});
