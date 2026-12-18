import express from "express";
import request from "supertest";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

jest.mock("dotenv", () => ({ config: jest.fn() }));
jest.mock("../services/audioStreaming", () => ({}));
jest.mock("music-metadata", () => ({}));

jest.mock("../utils/db", () => {
    // Setup is complete, but no credential or user lookup succeeds.
    const absent = {
        findUnique: async () => null,
        findFirst: async () => null,
    };
    return {
        prisma: {
            user: { ...absent, count: async () => 1 },
            apiKey: absent,
            session: absent,
            deviceLinkCode: absent,
            shareLink: absent,
        },
    };
});
jest.mock("../utils/redis", () => ({ redisClient: { get: async () => null } }));
jest.mock("../utils/ioredis", () => ({
    createIORedisClient: () => ({ on: jest.fn() }),
}));
jest.mock("../workers/queues", () => ({}));
jest.mock("../utils/systemSettings", () => ({
    getSystemSettings: async () => ({
        lidarrEnabled: true,
        lidarrUrl: "http://lidarr.invalid",
        lidarrApiKey: "fixture",
        lidarrWebhookSecret: "fixture",
    }),
}));
jest.mock("../services/backup/restoreLock", () => ({
    isRestoreLockHeld: async () => false,
}));
jest.mock("../services/backup/restoreJob", () => ({
    getRestoreStatus: async () => ({ state: "idle" }),
}));
jest.mock("../services/backup/restoreUploads", () => ({
    hasActiveRestoreUploadForRegistration: async () => false,
    getActiveRestoreUpload: async () => null,
}));
jest.mock("../services/backup/restartRequired", () => ({
    isRestartRequired: async () => false,
}));
// The timing-equalising hash for unknown users costs about 30 ms per request.
jest.mock("../utils/dummyCredential", () => ({
    ...jest.requireActual("../utils/dummyCredential"),
    runDummyBcrypt: async () => undefined,
}));
jest.mock("express-rate-limit", () => {
    const rateLimit = () =>
        ((_req, _res, next) => next()) as express.RequestHandler;
    return {
        ...jest.requireActual("express-rate-limit"),
        __esModule: true,
        default: rateLimit,
        rateLimit,
    };
});

// Nonstandard mounts in src/index.ts. Other names use kebab case.
const mounts: Record<string, string> = {
    subsonic: "/rest",
    youtubeMusic: "/api/ytmusic",
    playlistImport: "/api/import",
    libraryHealthDashboard: "/api/library-health",
    federation: "/api/federation/v1",
    federationAdmin: "/api/federation/admin",
};
function prefix(name: string) {
    const slug = name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    return mounts[name] ?? "/api/" + slug;
}

type Layer = {
    slash: boolean;
    route?: { path: string | string[]; methods: Record<string, boolean> };
    handle: { stack?: Layer[] };
};
type App = express.Express;
type Probe = { app: App; method: string; path: string; key: string };
function collect(app: App, base: string, stack: Layer[], routes: Probe[]) {
    // Nested library routers mount at the parent root. Keep traversal iterative.
    const pending = [{ stack, depth: 0 }];
    for (let i = 0; i < pending.length; i++) {
        const { stack: layers, depth } = pending[i];
        if (depth > 8 || pending.length > 128 || layers.length > 1500) {
            throw new Error("Router traversal limit: " + base);
        }
        for (const { route, handle, slash } of layers) {
            if (!route) {
                const stack = handle.stack;
                if (stack) {
                    if (!slash) {
                        throw new Error("Non-root nested router: " + base);
                    }
                    pending.push({ stack, depth: depth + 1 });
                }
                continue;
            }
            for (const method of Object.keys(route.methods)) {
                const verb = method === "_all" ? "ALL" : method.toUpperCase();
                for (const path of [route.path].flat()) {
                    if (typeof path !== "string" || routes.length >= 1200) {
                        throw new Error("Path or cap: " + base);
                    }
                    const key = verb + " " + base + path;
                    routes.push({ app, method, path: base + path, key });
                }
            }
        }
    }
}
function discover() {
    const root = join(__dirname, "../routes");
    const routes: Probe[] = [];
    const seen = new Set<express.Router>();
    const entries = readdirSync(root, { withFileTypes: true });
    if (entries.length > 200) {
        throw new Error("Route module limit");
    }
    for (const entry of entries) {
        const name = entry.name.replace(/\.ts$/, "");
        const dir = entry.isDirectory();
        const file = join(root, entry.name, dir ? "index.ts" : "");
        if (dir ? !existsSync(file) : !entry.name.endsWith(".ts")) {
            continue;
        }
        const router = require(file).default;
        if (!router?.stack || seen.has(router)) {
            continue;
        }
        seen.add(router);
        const app = express();
        app.use(express.json());
        app.use(prefix(name), router);
        collect(app, prefix(name), router.stack, routes);
    }
    return routes;
}

// Real auth reads SESSION_SECRET during import. Isolate existing settings from the host.
function loadRoutes() {
    const env = jest.replaceProperty(process, "env", {
        NODE_ENV: "test",
        FEDERATION_ENABLED: "true",
        MUSIC_PATH: "/unused",
        DATABASE_URL: "postgresql://localhost/unused",
        REDIS_URL: "redis://localhost",
        INTERNAL_API_SECRET: "i".repeat(48),
        SETTINGS_ENCRYPTION_KEY: "e".repeat(48),
        SESSION_SECRET: "x".repeat(48),
    });
    try {
        return discover();
    } finally {
        env.restore();
    }
}
const routes = loadRoutes();

type Expected = { status: number; body: object };
type Exception = { reason: string; gate?: Expected };
const exceptions = new Map<string, Exception>();
function allow(key: string, reason: string, gate?: Expected) {
    if (exceptions.has(key)) {
        throw new Error("Duplicate exception " + key);
    }
    exceptions.set(key, { reason, gate });
}
allow("GET /api/auth/config", "Advertise login methods");
allow("GET /api/auth/oidc/login", "Public OIDC login");
allow("GET /api/auth/oidc/callback", "Public OIDC callback");
allow("POST /api/auth/oidc/exchange", "Login code required");
allow("POST /api/auth/oidc/confirm-link", "Link credentials required");
allow("POST /api/auth/oidc/redeem-invite", "Pending invite required");
allow("POST /api/auth/login", "Login credentials required");
allow("POST /api/auth/logout", "Client discards its JWT");
allow("POST /api/auth/refresh", "Refresh token required");
allow("POST /api/auth/register", "Invite registration requires input");
allow("GET /api/backup/download", "Single-use download session", {
    status: 401,
    body: { error: "Backup session is invalid" },
});
allow("POST /api/device-link/verify", "Device code required");
allow("GET /api/device-link/status/:code", "Device polls by code");
allow("POST /api/onboarding/register", "First admin setup");
allow("GET /api/onboarding/status", "Public setup probe");
allow("GET /api/restore/status", "Pre-login probe");
allow("DELETE /api/restore/uploads/:uploadId", "Cancel by upload ID");
for (const key of [
    "POST /api/restore/uploads",
    "PUT /api/restore/uploads/:uploadId/chunks/:index",
    "POST /api/restore/uploads/:uploadId/complete",
]) {
    allow(key, "Fresh install only", {
        status: 403,
        body: { code: "RESTORE_UNAVAILABLE" },
    });
}
for (const suffix of ["", "/stream/:trackId", "/zip", "/cover"]) {
    const key = "GET /api/share-links/access/:token" + suffix;
    allow(key, "Unknown public token", {
        status: 404,
        body: { error: "Share link not found" },
    });
}
allow("GET /api/webhooks/lidarr/verify", "Public Lidarr connection probe");
allow("POST /api/webhooks/lidarr", "Configured webhook secret required", {
    status: 401,
    body: { error: "Unauthorized - Invalid webhook secret" },
});

// Unknown credentials answer code 40. A handler that runs without
// authentication answers "ok" or code 10 for its own missing parameters.
const failed = { status: "failed", error: { code: 40 } };
const unknownSubsonicUser = {
    f: "json",
    v: "1.16.1",
    c: "probe",
    u: "nobody",
    p: "nobody",
};
const schemes: Record<string, Expected> = {
    "/rest/": {
        status: 200,
        body: { "subsonic-response": failed },
    },
    "/api/federation/v1/": {
        status: 401,
        body: { error: "Federation peer authentication required" },
    },
};
const rules = Object.entries(schemes);
const defaultAuth = { status: 401, body: { code: "AUTH_REQUIRED" } };
function expectedFor({ key, path }: Probe): Expected | undefined {
    const exception = exceptions.get(key);
    if (exception) {
        return exception.gate;
    }
    return rules.find(([p]) => path.startsWith(p))?.[1] ?? defaultAuth;
}

test("covers the mounted routers and has no stale exceptions", () => {
    const keys = new Set(routes.map((r) => r.key));
    // Guard only against discovery finding a fragment of the app.
    expect(keys.size).toBeGreaterThan(400);
    for (const [mount] of rules) {
        expect(routes.some(({ path }) => path.startsWith(mount))).toBe(true);
    }
    expect([...exceptions.keys()].filter((key) => !keys.has(key))).toEqual([]);
});

const verbs = [
    "get",
    "post",
    "put",
    "delete",
    "patch",
    "options",
    "head",
] as const;
async function probeRoute({ app, method, path, key }: Probe) {
    const url = path
        .replace(/:\w+/g, "missing")
        .replace("{*splat}", "missing")
        .replace(/[{}]/g, "");
    const verb = verbs.find((v) => v === (method === "_all" ? "get" : method));
    if (!verb) {
        throw new Error("Unsupported verb: " + key);
    }
    const probe = request(app)[verb](url);
    if (path.startsWith("/rest/")) {
        probe.query(unknownSubsonicUser);
    }
    if (verb === "post" || verb === "patch" || verb === "put") {
        probe.send({});
    }
    return probe.timeout({ deadline: 2000 });
}

const fields = ["code", "error", "subsonic-response", "status", "available"];
test("anonymous requests respect each route's auth boundary", async () => {
    const violations: string[] = [];
    for (const route of routes) {
        const gate = expectedFor(route);
        const expected = gate
            ? `${route.key}: expected ${gate.status} ${JSON.stringify(gate.body)}`
            : `${route.key}: unexpected 401 AUTH_REQUIRED`;
        const response = await probeRoute(route).catch((error: unknown) =>
            error instanceof Error && "timeout" in error ? "timeout" : "error",
        );
        if (typeof response === "string") {
            violations.push(`${expected}, got request ${response}`);
            continue;
        }
        try {
            if (gate) {
                expect(response.status).toBe(gate.status);
                expect(response.body).toMatchObject(gate.body);
            } else {
                expect(response).not.toMatchObject(defaultAuth);
            }
        } catch {
            const json = JSON.stringify(response.body ?? null, fields);
            const snippet = json.slice(0, 200);
            violations.push(`${expected}, got ${response.status} ${snippet}`);
        }
    }
    expect(violations).toEqual([]);
}, 60_000);
